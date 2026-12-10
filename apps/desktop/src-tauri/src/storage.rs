use crate::{
    error::{Error, Result},
    media,
    paths::{reject_links, DataRoot},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const SCHEMA_VERSION: u32 = 2;
const MAX_SNAPSHOT_BYTES: usize = 256 * 1024 * 1024;
type Entries = BTreeMap<(String, String), String>;
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacementReceipt {
    pub generation: String,
    pub revision: i64,
    pub checkpoint_id: Option<String>,
}

enum WriteMode<'a> {
    Save,
    Replace(Option<&'a str>),
}

pub struct Store {
    connection: Connection,
    root: DataRoot,
    data: PathBuf,
}

pub fn validate(value: &Value) -> Result<()> {
    fn inspect(value: &Value, depth: usize) -> Result<()> {
        if depth > 100 {
            return Err(Error::new("invalid_input"));
        }
        match value {
            Value::Object(object) => {
                for (key, item) in object {
                    let normalized: String = key
                        .chars()
                        .filter(char::is_ascii_alphanumeric)
                        .flat_map(char::to_lowercase)
                        .collect();
                    if [
                        "apikey",
                        "aikey",
                        "aiapikey",
                        "minerutoken",
                        "accesstoken",
                        "refreshtoken",
                        "password",
                        "webdavpassword",
                        "secret",
                        "clientsecret",
                        "authorization",
                        "credentials",
                        "credential",
                        "credentialref",
                        "credentialreference",
                        "credentialid",
                        "credentialtarget",
                    ]
                    .contains(&normalized.as_str())
                    {
                        return Err(Error::new("sensitive_data"));
                    }
                    if ["__proto__", "constructor", "prototype"].contains(&key.as_str()) {
                        return Err(Error::new("invalid_input"));
                    }
                    inspect(item, depth + 1)?;
                }
            }
            Value::Array(items) => {
                for item in items {
                    inspect(item, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    inspect(value, 0)?;
    if value["schemaVersion"] != 1 {
        return Err(Error::new("unsupported_version"));
    }
    for field in ["wrongBook", "favorites", "settings", "crossPlatformMeta"] {
        if !value[field].is_object() {
            return Err(Error::new("invalid_input"));
        }
    }
    if !value["activeBankId"].is_string() {
        return Err(Error::new("invalid_input"));
    }
    let banks = value["banks"]
        .as_array()
        .ok_or_else(|| Error::new("invalid_input"))?;
    let records = value["records"]
        .as_array()
        .ok_or_else(|| Error::new("invalid_input"))?;
    unique_ids(banks)?;
    unique_ids(records)?;
    for bank in banks {
        if !bank["name"].is_string() {
            return Err(Error::new("invalid_input"));
        }
        let questions = bank["questions"]
            .as_array()
            .ok_or_else(|| Error::new("invalid_input"))?;
        unique_ids(questions)?;
        for question in questions {
            if !question["type"].is_string()
                || !question["question"].is_string()
                || !question["options"].is_array()
                || !question["answer"]
                    .as_array()
                    .is_some_and(|answers| answers.iter().all(Value::is_string))
            {
                return Err(Error::new("invalid_input"));
            }
        }
    }
    Ok(())
}
fn unique_ids(items: &[Value]) -> Result<()> {
    let mut ids = HashSet::new();
    for item in items {
        if !ids.insert(id(item)?.to_owned()) {
            return Err(Error::new("invalid_input"));
        }
    }
    Ok(())
}
fn id(item: &Value) -> Result<&str> {
    item["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 1024)
        .ok_or_else(|| Error::new("invalid_input"))
}

fn flatten(snapshot: &Value) -> Result<Entries> {
    let mut entries = Entries::new();
    let mut header = snapshot.clone();
    let object = header
        .as_object_mut()
        .ok_or_else(|| Error::new("invalid_input"))?;
    let banks = object
        .remove("banks")
        .ok_or_else(|| Error::new("invalid_input"))?;
    let records = object
        .remove("records")
        .ok_or_else(|| Error::new("invalid_input"))?;
    let mut bank_order = Vec::new();
    for bank in banks
        .as_array()
        .ok_or_else(|| Error::new("invalid_input"))?
    {
        let bank_id = id(bank)?.to_owned();
        bank_order.push(json!(bank_id));
        let mut metadata = bank.clone();
        let questions = metadata
            .as_object_mut()
            .ok_or_else(|| Error::new("invalid_input"))?
            .remove("questions")
            .ok_or_else(|| Error::new("invalid_input"))?;
        let mut order = Vec::new();
        for question in questions
            .as_array()
            .ok_or_else(|| Error::new("invalid_input"))?
        {
            let question_id = id(question)?;
            order.push(json!(question_id));
            entries.insert(
                (format!("questions:{bank_id}"), question_id.to_owned()),
                serde_json::to_string(question)?,
            );
        }
        entries.insert(
            ("question_order".into(), bank_id.clone()),
            serde_json::to_string(&order)?,
        );
        entries.insert(("banks".into(), bank_id), serde_json::to_string(&metadata)?);
    }
    let mut record_order = Vec::new();
    for record in records
        .as_array()
        .ok_or_else(|| Error::new("invalid_input"))?
    {
        let record_id = id(record)?;
        record_order.push(json!(record_id));
        entries.insert(
            ("records".into(), record_id.to_owned()),
            serde_json::to_string(record)?,
        );
    }
    entries.insert(
        ("order".into(), "banks".into()),
        serde_json::to_string(&bank_order)?,
    );
    entries.insert(
        ("order".into(), "records".into()),
        serde_json::to_string(&record_order)?,
    );
    for (key, value) in header
        .as_object()
        .ok_or_else(|| Error::new("invalid_input"))?
    {
        entries.insert(("state".into(), key.clone()), serde_json::to_string(value)?);
    }
    Ok(entries)
}

fn active_data(root: &Path) -> Result<PathBuf> {
    let marker = root.join("active.json");
    reject_links(&marker)?;
    if !marker.exists() {
        return Ok(root.to_owned());
    }
    if fs::metadata(&marker)?.len() > 128 {
        return Err(Error::new("corrupt_data"));
    }
    let generation: String = serde_json::from_slice(&fs::read(marker)?)?;
    if uuid::Uuid::parse_str(&generation).is_err() || generation.len() != 36 {
        return Err(Error::new("corrupt_data"));
    }
    let path = root.join("generations").join(generation);
    reject_links(&path)?;
    if !path.join("library.sqlite3").is_file() {
        return Err(Error::new("corrupt_data"));
    }
    Ok(path)
}
fn snapshot_names(root: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(root.join("snapshots"))? {
        let entry = entry?;
        reject_links(&entry.path())?;
        reject_links(&entry.path().join("complete"))?;
        if entry.file_type()?.is_dir() && entry.path().join("complete").is_file() {
            names.push(
                entry
                    .file_name()
                    .to_str()
                    .ok_or_else(|| Error::new("corrupt_data"))?
                    .to_owned(),
            );
        }
    }
    names.sort();
    Ok(names)
}

fn activate_generation(root: &Path, destination: &Path, generation: &str) -> Result<()> {
    use std::io::Write;
    let active = root.join("active.json");
    reject_links(&active)?;
    if active.exists() {
        fs::copy(&active, destination.join("previous-active.json"))?;
    }
    // 原始数据库/WAL 不移动不删除；只有完整恢复副本通过校验后才原子切换活动代。
    let temporary = root.join(format!("active-{generation}.pending"));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    file.write_all(serde_json::to_string(&generation)?.as_bytes())?;
    file.sync_all()?;
    drop(file);
    fs::rename(temporary, active)?;
    Ok(())
}

impl Store {
    pub fn summary_response(&self) -> Result<Value> {
        let snapshot = self.summary()?;
        Ok(
            json!({"revision":self.revision()?,"generation":self.generation()?,"hasData":snapshot.is_some(),"snapshot":snapshot}),
        )
    }
    pub fn latest_questions(&self, bank_id: &str, ids: &[String]) -> Result<Vec<Value>> {
        if ids.is_empty() || ids.len() > 200 {
            return Err(Error::new("invalid_input"));
        }
        let category = format!("questions:{bank_id}");
        let mut result = Vec::new();
        let mut remaining = MAX_SNAPSHOT_BYTES;
        for id in ids {
            let payload: Option<String> = self
                .connection
                .query_row(
                    "SELECT payload FROM entries WHERE category=?1 AND id=?2",
                    params![category, id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(encoded) = payload {
                let mut value = serde_json::from_str(&encoded)?;
                media::transform_limited(
                    &mut value,
                    &self.data.join("media"),
                    true,
                    &mut remaining,
                )?;
                result.push(value);
            }
        }
        Ok(result)
    }
    pub fn hydrate(&self, mut value: Value, revision: i64) -> Result<Value> {
        if revision != self.revision()? {
            return Err(Error::new("revision_conflict"));
        }
        if serde_json::to_vec(&value)?.len() > MAX_SNAPSHOT_BYTES {
            return Err(Error::new("response_too_large"));
        }
        media::transform(&mut value, &self.data.join("media"), true)?;
        Ok(value)
    }
    pub fn summary(&self) -> Result<Option<Value>> {
        // 只将列表所需的 JSON 值读入 Rust，避免启动和跨窗刷新重建正文及复盘数据。
        // 非法 JSON 原样交给快照组装器，以保留当前损坏数据的错误处理。
        let entries = self.select_entries(
            "SELECT category, id, CASE
                WHEN category GLOB 'questions:*' AND json_valid(payload) THEN
                    json_object('id', payload -> '$.id', 'type', payload -> '$.type',
                                'number', payload -> '$.number')
                WHEN category = 'records' AND json_valid(payload) THEN
                    CASE json_type(payload) WHEN 'object' THEN
                        (SELECT json_group_object(field.key, payload -> field.fullkey)
                         FROM json_each(payload) AS field
                         WHERE field.key IN ('id','mode','name','bankName','date','total','answered',
                            'correct','wrong','accuracy','score','totalScore','passScore','passed',
                            'duration','scopeType','reviewSummary'))
                    ELSE payload END
                ELSE payload END
             FROM entries",
        )?;
        let Some(mut snapshot) = Self::assemble_snapshot(entries)? else {
            return Ok(None);
        };
        for bank in snapshot["banks"]
            .as_array_mut()
            .ok_or_else(|| Error::new("corrupt_data"))?
        {
            for question in bank["questions"]
                .as_array_mut()
                .ok_or_else(|| Error::new("corrupt_data"))?
            {
                *question = json!({"id":question["id"],"type":question["type"],"number":question["number"],"question":"","options":[],"answer":[]});
            }
        }
        if snapshot["records"]
            .as_array()
            .ok_or_else(|| Error::new("corrupt_data"))?
            .iter()
            .any(|record| !record.is_object())
        {
            return Err(Error::new("corrupt_data"));
        }
        Ok(Some(snapshot))
    }
    pub fn details(
        &self,
        collection: &str,
        bank_id: &str,
        ids: &[String],
        revision: i64,
    ) -> Result<Vec<Value>> {
        if revision != self.revision()? {
            return Err(Error::new("revision_conflict"));
        }
        if ids.is_empty() || ids.len() > 200 {
            return Err(Error::new("invalid_input"));
        }
        let category = match collection {
            "questions" => format!("questions:{bank_id}"),
            "records" => "records".into(),
            _ => return Err(Error::new("invalid_input")),
        };
        let mut result = Vec::new();
        let mut remaining = MAX_SNAPSHOT_BYTES;
        for id in ids {
            let mut item = self.entry(&category, id)?;
            media::transform_limited(&mut item, &self.data.join("media"), true, &mut remaining)?;
            result.push(item);
        }
        Ok(result)
    }
    pub fn has_data(&self) -> Result<bool> {
        Ok(self
            .connection
            .query_row("SELECT EXISTS(SELECT 1 FROM entries)", [], |row| row.get(0))?)
    }
    fn entry(&self, category: &str, id: &str) -> Result<Value> {
        let encoded: String = self.connection.query_row(
            "SELECT payload FROM entries WHERE category=?1 AND id=?2",
            params![category, id],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(&encoded)?)
    }
    pub fn page(
        &self,
        kind: &str,
        bank_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        if !(1..=200).contains(&limit) {
            return Err(Error::new("invalid_input"));
        }
        let revision = self.revision()?;
        let generation = self.generation()?;
        let offset = if let Some(cursor) = cursor {
            let (epoch, cursor) = cursor
                .split_once(':')
                .ok_or_else(|| Error::new("invalid_input"))?;
            if epoch != generation {
                return Err(Error::new("generation_conflict"));
            }
            let (version, offset) = cursor
                .split_once(':')
                .ok_or_else(|| Error::new("invalid_input"))?;
            if version
                .parse::<i64>()
                .map_err(|_| Error::new("invalid_input"))?
                != revision
            {
                return Err(Error::new("revision_conflict"));
            }
            offset
                .parse::<usize>()
                .map_err(|_| Error::new("invalid_input"))?
        } else {
            0
        };
        let (order, category) = match kind {
            "banks" => (self.entry("order", "banks")?, "banks".to_owned()),
            "records" => (self.entry("order", "records")?, "records".to_owned()),
            "questions" => (
                self.entry("question_order", bank_id)?,
                format!("questions:{bank_id}"),
            ),
            _ => return Err(Error::new("invalid_input")),
        };
        let order = order.as_array().ok_or_else(|| Error::new("corrupt_data"))?;
        if offset > order.len() {
            return Err(Error::new("invalid_input"));
        }
        let mut items = Vec::new();
        for id in order.iter().skip(offset).take(limit) {
            let id = id.as_str().ok_or_else(|| Error::new("corrupt_data"))?;
            let mut item = self.entry(&category, id)?;
            if kind == "banks" {
                item["questionCount"] = json!(self
                    .entry("question_order", id)?
                    .as_array()
                    .ok_or_else(|| Error::new("corrupt_data"))?
                    .len());
            } else {
                media::transform(&mut item, &self.data.join("media"), true)?;
            }
            items.push(item);
        }
        let next = offset + items.len();
        Ok(
            json!({"generation":generation,"revision":revision,"items":items,"nextCursor":if next<order.len(){Some(format!("{generation}:{revision}:{next}"))}else{None}}),
        )
    }
    pub fn snapshots(&self) -> Result<Vec<String>> {
        snapshot_names(&self.root.path)
    }
    pub fn recovery_snapshots(path: &Path) -> Result<Vec<String>> {
        let root = DataRoot::open(path)?;
        snapshot_names(&root.path)
    }
    pub fn recover(path: &Path, snapshot_id: &str) -> Result<()> {
        let root = DataRoot::open(path)?;
        if !snapshot_names(&root.path)?
            .iter()
            .any(|name| name == snapshot_id)
        {
            return Err(Error::new("permission_denied"));
        }
        let source = Store::open_mode(&root.path.join("snapshots").join(snapshot_id), false)?;
        let expected = source.read()?.ok_or_else(|| Error::new("corrupt_data"))?;
        let generations = root.path.join("generations");
        reject_links(&generations)?;
        fs::create_dir_all(&generations)?;
        let generation = uuid::Uuid::new_v4().to_string();
        let destination = generations.join(&generation);
        fs::create_dir(&destination)?;
        fs::create_dir(destination.join("media"))?;
        let mut database = Connection::open(destination.join("library.sqlite3"))?;
        {
            let backup = rusqlite::backup::Backup::new(&source.connection, &mut database)?;
            backup.run_to_completion(128, Duration::from_millis(1), None)?;
        }
        drop(database);
        for entry in fs::read_dir(source.data.join("media"))? {
            let entry = entry?;
            reject_links(&entry.path())?;
            if entry.file_type()?.is_file() && entry.file_name().to_string_lossy().len() == 64 {
                fs::copy(
                    entry.path(),
                    destination.join("media").join(entry.file_name()),
                )?;
            }
        }
        let check = Store::open(&destination)?;
        check.connection.execute(
            "UPDATE library_generation SET value=?1 WHERE id=1",
            [&generation],
        )?;
        if check.read()? != Some(expected) {
            return Err(Error::new("integrity_failed"));
        }
        drop(check);
        activate_generation(&root.path, &destination, &generation)
    }
    pub fn recover_import(path: &Path, snapshot: &Value) -> Result<()> {
        validate(snapshot)?;
        let root = DataRoot::open(path)?;
        let generations = root.path.join("generations");
        reject_links(&generations)?;
        fs::create_dir_all(&generations)?;
        let generation = uuid::Uuid::new_v4().to_string();
        let destination = generations.join(&generation);
        let mut store = Store::open(&destination)?;
        store.write("recovery-import", 0, snapshot)?;
        if store.read()?.as_ref() != Some(snapshot) {
            return Err(Error::new("integrity_failed"));
        }
        drop(store);
        activate_generation(&root.path, &destination, &generation)
    }
    pub fn restore(
        &mut self,
        snapshot_id: &str,
        operation: &str,
        expected_revision: i64,
    ) -> Result<i64> {
        let snapshot = self.snapshot_contents(snapshot_id)?;
        self.replace(operation, expected_revision, &snapshot)
    }
    pub fn snapshot_contents(&self, snapshot_id: &str) -> Result<Value> {
        Self::read_snapshot_copy(&self.root.path, snapshot_id)
    }
    pub fn recovery_contents(path: &Path, snapshot_id: &str) -> Result<Value> {
        let root = DataRoot::open(path)?;
        Self::read_snapshot_copy(&root.path, snapshot_id)
    }
    fn read_snapshot_copy(root: &Path, snapshot_id: &str) -> Result<Value> {
        if !snapshot_names(root)?.iter().any(|name| name == snapshot_id) {
            return Err(Error::new("permission_denied"));
        }
        let source = Store::open_mode(&root.join("snapshots").join(snapshot_id), false)?;
        source.read()?.ok_or_else(|| Error::new("corrupt_data"))
    }
    pub fn migrate(&mut self, source: &Value) -> Result<i64> {
        validate(source)?;
        let bytes = serde_json::to_vec(source)?;
        let hash = media::digest(&bytes);
        let operation = format!("migration-{hash}");
        if let Some(revision) = self.operation(&operation)? {
            return Ok(revision);
        }
        if self.read_raw()?.is_some() || self.revision()? != 0 {
            return Err(Error::new("revision_conflict"));
        }
        let recovery = self
            .root
            .path
            .join("snapshots")
            .join(format!("migration-{hash}.json"));
        reject_links(&recovery)?;
        if recovery.exists() {
            if fs::read(&recovery)? != bytes {
                return Err(Error::new("integrity_failed"));
            }
        } else {
            use std::io::Write;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&recovery)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
        }
        // 来源摘要即持久操作标记，与业务数据同事务提交；秘密不进入恢复副本。
        self.write(&operation, 0, source)
    }
    pub fn replace(
        &mut self,
        operation: &str,
        expected_revision: i64,
        snapshot: &Value,
    ) -> Result<i64> {
        validate(snapshot)?;
        if self.operation(operation)?.is_some() {
            return self.write_digest(
                operation,
                expected_revision,
                snapshot,
                None,
                &[],
                WriteMode::Replace(None),
            );
        }
        if self.revision()? != expected_revision {
            return Err(Error::new("revision_conflict"));
        }
        let checkpoint_id = self.checkpoint_id()?;
        self.replace_after_checkpoint(operation, expected_revision, snapshot, None, &checkpoint_id)
    }
    pub fn replace_after_checkpoint(
        &mut self,
        operation: &str,
        expected_revision: i64,
        snapshot: &Value,
        request_digest: Option<String>,
        checkpoint_id: &str,
    ) -> Result<i64> {
        self.write_digest(
            operation,
            expected_revision,
            snapshot,
            request_digest,
            &[],
            WriteMode::Replace(Some(checkpoint_id)),
        )
    }
    pub fn confirm_replacement(
        &self,
        operation: &str,
        digest: &str,
    ) -> Result<Option<ReplacementReceipt>> {
        let result: Option<(String, i64)> = self
            .connection
            .query_row(
                "SELECT digest, revision FROM operations WHERE id=?1",
                [operation],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((stored, revision)) = result else {
            return Ok(None);
        };
        let result = stored
            .strip_prefix(digest)
            .and_then(|suffix| suffix.strip_prefix(':'))
            .ok_or_else(|| Error::new("duplicate_operation"))?;
        // 早期回执只有代次；同库恢复后仍可识别它，不能把其他操作的恢复点配给旧回执。
        let (generation, checkpoint_id) = match result.split_once('|') {
            Some((generation, id)) => (generation, Some(id.to_owned())),
            None => (result, None),
        };
        if uuid::Uuid::parse_str(generation).is_err() {
            return Err(Error::new("duplicate_operation"));
        }
        self.assert_generation(generation)?;
        Ok(Some(ReplacementReceipt {
            generation: generation.to_owned(),
            revision,
            checkpoint_id,
        }))
    }
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_mode(path, true)
    }
    // 旧恢复点必须原样可供旧版本重新使用，升级只作用于活动库或待激活的副本。
    fn open_mode(path: &Path, writable: bool) -> Result<Self> {
        let root = DataRoot::open(path)?;
        let data = active_data(&root.path)?;
        let file = data.join("library.sqlite3");
        for suffix in [
            "library.sqlite3",
            "library.sqlite3-wal",
            "library.sqlite3-shm",
        ] {
            reject_links(&data.join(suffix))?;
        }
        let connection = if writable {
            Connection::open(file)?
        } else {
            Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?
        };
        connection.busy_timeout(Duration::from_secs(2))?;
        let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(Error::new("unsupported_version"));
        }
        let integrity: String =
            connection.pragma_query_value(None, "quick_check", |row| row.get(0))?;
        if integrity != "ok" {
            return Err(Error::new("corrupt_data"));
        }
        if !writable {
            return if version == 0 {
                Err(Error::new("corrupt_data"))
            } else {
                Ok(Self {
                    connection,
                    root,
                    data,
                })
            };
        }
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        if version == 0 {
            let count: i64 = connection.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table'",
                [],
                |row| row.get(0),
            )?;
            if count != 0 {
                return Err(Error::new("corrupt_data"));
            }
            connection.execute_batch(include_str!("../migrations/001.sql"))?;
        }
        if version < 2 {
            connection.execute_batch(include_str!("../migrations/002.sql"))?;
        }
        Ok(Self {
            connection,
            root,
            data,
        })
    }
    pub fn revision(&self) -> Result<i64> {
        Ok(self
            .connection
            .query_row("SELECT revision FROM metadata WHERE id=1", [], |row| {
                row.get(0)
            })?)
    }
    pub fn generation(&self) -> Result<String> {
        Ok(self.connection.query_row(
            "SELECT value FROM library_generation WHERE id=1",
            [],
            |row| row.get(0),
        )?)
    }
    pub fn assert_generation(&self, expected: &str) -> Result<()> {
        if self.generation()? == expected {
            Ok(())
        } else {
            Err(Error::new("generation_conflict"))
        }
    }
    pub fn has_legacy_migration(&self) -> Result<bool> {
        Ok(self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE id LIKE 'migration-%')",
            [],
            |row| row.get(0),
        )?)
    }
    pub fn operation(&self, operation: &str) -> Result<Option<i64>> {
        Ok(self
            .connection
            .query_row(
                "SELECT revision FROM operations WHERE id=?1",
                [operation],
                |row| row.get(0),
            )
            .optional()?)
    }
    fn entries(&self) -> Result<Entries> {
        self.select_entries("SELECT category,id,payload FROM entries")
    }
    fn select_entries(&self, sql: &str) -> Result<Entries> {
        let mut statement = self.connection.prepare(sql)?;
        let rows = statement.query_map([], |row| Ok(((row.get(0)?, row.get(1)?), row.get(2)?)))?;
        Ok(rows.collect::<std::result::Result<Entries, _>>()?)
    }
    fn read_raw(&self) -> Result<Option<Value>> {
        Self::assemble_snapshot(self.entries()?)
    }
    fn assemble_snapshot(entries: Entries) -> Result<Option<Value>> {
        if entries.is_empty() {
            return Ok(None);
        }
        let get = |category: &str, id: &str| -> Result<Value> {
            Ok(serde_json::from_str(
                entries
                    .get(&(category.to_owned(), id.to_owned()))
                    .ok_or_else(|| Error::new("corrupt_data"))?,
            )?)
        };
        let mut state = Map::new();
        for ((category, id), payload) in &entries {
            if category == "state" {
                state.insert(id.clone(), serde_json::from_str(payload)?);
            }
        }
        let mut banks = Vec::new();
        for bank_id in get("order", "banks")?
            .as_array()
            .ok_or_else(|| Error::new("corrupt_data"))?
        {
            let bank_id = bank_id.as_str().ok_or_else(|| Error::new("corrupt_data"))?;
            let mut bank = get("banks", bank_id)?;
            let mut questions = Vec::new();
            for question_id in get("question_order", bank_id)?
                .as_array()
                .ok_or_else(|| Error::new("corrupt_data"))?
            {
                questions.push(get(
                    &format!("questions:{bank_id}"),
                    question_id
                        .as_str()
                        .ok_or_else(|| Error::new("corrupt_data"))?,
                )?);
            }
            bank["questions"] = json!(questions);
            banks.push(bank);
        }
        let mut records = Vec::new();
        for record_id in get("order", "records")?
            .as_array()
            .ok_or_else(|| Error::new("corrupt_data"))?
        {
            records.push(get(
                "records",
                record_id
                    .as_str()
                    .ok_or_else(|| Error::new("corrupt_data"))?,
            )?);
        }
        state.insert("banks".into(), json!(banks));
        state.insert("records".into(), json!(records));
        Ok(Some(Value::Object(state)))
    }
    pub fn read(&self) -> Result<Option<Value>> {
        let mut value = self.read_raw()?;
        if let Some(value) = &mut value {
            media::transform(value, &self.data.join("media"), true)?;
            validate(value)?;
        }
        Ok(value)
    }
    pub(crate) fn stage_restore_media(&self, snapshot: &mut Value) -> Result<()> {
        if serde_json::to_vec(snapshot)?.len() > MAX_SNAPSHOT_BYTES {
            return Err(Error::new("response_too_large"));
        }
        // 恢复点已就绪；此时只写入按内容寻址的媒体，未提交引用不会影响旧题库或旧服务授权。
        let directory = self.data.join("media");
        media::transform(snapshot, &directory, false).map_err(|error| {
            if error.code == "quota_exceeded" {
                Error::new("restore_space")
            } else {
                error
            }
        })?;
        media::verify_references(snapshot, &directory)
    }
    pub fn write(
        &mut self,
        operation: &str,
        expected_revision: i64,
        snapshot: &Value,
    ) -> Result<i64> {
        self.write_digest(
            operation,
            expected_revision,
            snapshot,
            None,
            &[],
            WriteMode::Save,
        )
    }
    pub fn commit(
        &mut self,
        operation: &str,
        expected_revision: i64,
        mut changes: Vec<crate::changes::Change>,
    ) -> Result<i64> {
        if changes.is_empty() || changes.len() > 100_000 {
            return Err(Error::new("invalid_input"));
        }
        let encoded = serde_json::to_vec(&changes)?;
        if encoded.len() > MAX_SNAPSHOT_BYTES {
            return Err(Error::new("response_too_large"));
        }
        let hash = format!("changes:{}:{}", expected_revision, media::digest(&encoded));
        let previous: Option<(String, i64)> = self
            .connection
            .query_row(
                "SELECT digest,revision FROM operations WHERE id=?1",
                [operation],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((stored, revision)) = previous {
            return if stored == hash {
                Ok(revision)
            } else {
                Err(Error::new("duplicate_operation"))
            };
        }
        let current = self.revision()?;
        if expected_revision > current || expected_revision < 0 {
            return Err(Error::new("revision_conflict"));
        }
        let mut snapshot = self.read_raw()?.ok_or_else(|| Error::new("not_ready"))?;
        let mut actions = BTreeMap::new();
        // 导入可在一笔提交中新增题目及收藏，学习关联须核对整批完成后的题目身份。
        changes.sort_by_key(|change| {
            matches!(
                change,
                crate::changes::Change::SetFavorite { .. } | crate::changes::Change::Answer { .. }
            )
        });
        for change in changes {
            if expected_revision < current {
                self.check_rebase(&change, expected_revision)?;
            }
            if let crate::changes::Change::Answer { action } = change {
                let digest = media::digest(&serde_json::to_vec(&action)?);
                let previous: Option<String> = self
                    .connection
                    .query_row(
                        "SELECT digest FROM study_actions WHERE id=?1",
                        [&action.action_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(stored) = previous.as_ref().or_else(|| actions.get(&action.action_id)) {
                    if stored != &digest {
                        return Err(Error::new("duplicate_operation"));
                    }
                    continue;
                }
                crate::changes::apply_answer(&mut snapshot, &action, &self.connection)?;
                actions.insert(action.action_id, digest);
            } else {
                crate::changes::apply(&mut snapshot, vec![change])?;
            }
        }
        self.write_digest(
            operation,
            current,
            &snapshot,
            Some(hash),
            &actions.into_iter().collect::<Vec<_>>(),
            WriteMode::Save,
        )
    }
    fn check_rebase(&self, change: &crate::changes::Change, base: i64) -> Result<()> {
        use crate::changes::Change;
        let (category, key) = match change {
            Change::PutQuestion { bank_id, question } => {
                (format!("questions:{bank_id}"), id(question)?)
            }
            Change::PutBankMetadata { bank } => ("banks".to_owned(), id(bank)?),
            Change::PutRecord { record } => ("records".to_owned(), id(record)?),
            Change::Answer { .. }
            | Change::SetFavorite { .. }
            | Change::PrependRecord { .. }
            | Change::TouchBank { .. }
            | Change::HeaderField { .. } => return Ok(()),
            _ => return Err(Error::new("revision_conflict")),
        };
        let last: Option<i64> = self
            .connection
            .query_row(
                "SELECT revision FROM entry_revisions WHERE category=?1 AND id=?2",
                params![category, key],
                |r| r.get(0),
            )
            .optional()?;
        if last.is_some_and(|revision| revision > base) {
            return Err(Error::new("revision_conflict"));
        }
        Ok(())
    }
    fn write_digest(
        &mut self,
        operation: &str,
        expected_revision: i64,
        snapshot: &Value,
        request_digest: Option<String>,
        actions: &[(String, String)],
        mode: WriteMode<'_>,
    ) -> Result<i64> {
        validate(snapshot)?;
        let encoded = serde_json::to_vec(snapshot)?;
        if encoded.len() > MAX_SNAPSHOT_BYTES || operation.is_empty() || operation.len() > 256 {
            return Err(Error::new("invalid_input"));
        }
        let replacing = matches!(mode, WriteMode::Replace(_));
        let hash = request_digest.unwrap_or_else(|| {
            let kind = if replacing { "replace" } else { "snapshot" };
            format!("{kind}:{expected_revision}:{}", media::digest(&encoded))
        });
        let restored_generation = replacing.then(|| uuid::Uuid::new_v4().to_string());
        // 恢复完成即轮换代次。把结果代次与请求摘要写入同一回执，断线重试才能识别原事务。
        let hash = if let Some(generation) = &restored_generation {
            if let Some(receipt) = self.confirm_replacement(operation, &hash)? {
                return Ok(receipt.revision);
            }
            match mode {
                WriteMode::Replace(Some(checkpoint_id)) => {
                    format!("{hash}:{generation}|{checkpoint_id}")
                }
                _ => format!("{hash}:{generation}"),
            }
        } else {
            hash
        };
        let prior: Option<(String, i64)> = self
            .connection
            .query_row(
                "SELECT digest,revision FROM operations WHERE id=?1",
                [operation],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((old, revision)) = prior {
            return if old == hash {
                Ok(revision)
            } else {
                Err(Error::new("duplicate_operation"))
            };
        }
        if self.revision()? != expected_revision {
            return Err(Error::new("revision_conflict"));
        }
        let mut stored = snapshot.clone();
        media::transform(&mut stored, &self.data.join("media"), false)?;
        media::verify_references(&stored, &self.data.join("media"))?;
        let next = flatten(&stored)?;
        let previous = self.entries()?;
        // 同一原生 mutex 和根锁覆盖媒体落地、差量更新、修订及操作回执。
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let revision = expected_revision
            .checked_add(1)
            .ok_or_else(|| Error::new("invalid_input"))?;
        let update_revision = |category: &str, id: &str| -> Result<()> {
            transaction.execute("INSERT INTO entry_revisions(category,id,revision) VALUES(?1,?2,?3) ON CONFLICT(category,id) DO UPDATE SET revision=excluded.revision",params![category,id,revision])?;
            Ok(())
        };
        for ((category, id), payload) in &next {
            if previous.get(&(category.clone(), id.clone())) != Some(payload) {
                update_revision(category, id)?;
                transaction.execute("INSERT INTO entries(category,id,payload) VALUES(?1,?2,?3) ON CONFLICT(category,id) DO UPDATE SET payload=excluded.payload", params![category,id,payload])?;
            }
        }
        for (category, id) in previous.keys() {
            if !next.contains_key(&(category.clone(), id.clone())) {
                update_revision(category, id)?;
                transaction.execute(
                    "DELETE FROM entries WHERE category=?1 AND id=?2",
                    params![category, id],
                )?;
            }
        }
        if let Some(generation) = restored_generation {
            transaction.execute(
                "UPDATE library_generation SET value=?1 WHERE id=1",
                [generation],
            )?;
            transaction.execute("DELETE FROM study_actions", [])?;
        }
        for (id, digest) in actions {
            transaction.execute(
                "INSERT INTO study_actions(id,digest) VALUES(?1,?2)",
                params![id, digest],
            )?;
        }
        transaction.execute(
            "UPDATE metadata SET revision=?1 WHERE id=1 AND revision=?2",
            params![revision, expected_revision],
        )?;
        transaction.execute(
            "INSERT INTO operations(id,digest,revision) VALUES(?1,?2,?3)",
            params![operation, hash, revision],
        )?;
        transaction.commit()?;
        Ok(revision)
    }
    pub fn checkpoint_id(&self) -> Result<String> {
        self.checkpoint()?
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .ok_or_else(|| Error::new("storage_unavailable"))
    }
    pub fn checkpoint(&self) -> Result<PathBuf> {
        let before = self.read()?;
        // SQLite 备份复制完整逻辑页（含 WAL），恢复点也保留已有媒体。两者都要在同一数据卷落盘。
        let pages: i64 = self
            .connection
            .pragma_query_value(None, "page_count", |row| row.get(0))?;
        let page_size: i64 = self
            .connection
            .pragma_query_value(None, "page_size", |row| row.get(0))?;
        let mut required = pages
            .checked_mul(page_size)
            .and_then(|size| u64::try_from(size).ok())
            .ok_or_else(|| Error::new("corrupt_data"))?;
        for entry in fs::read_dir(self.data.join("media"))? {
            let entry = entry?;
            reject_links(&entry.path())?;
            if entry.file_type()?.is_file() && entry.file_name().to_string_lossy().len() == 64 {
                required = required.saturating_add(entry.metadata()?.len());
            }
        }
        if !crate::paths::has_free_bytes(&self.root.path, required)? {
            return Err(Error::new("restore_space"));
        }
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::new("storage_unavailable"))?
            .as_nanos();
        let destination = self
            .root
            .path
            .join("snapshots")
            .join(format!("revision-{}-{timestamp}", self.revision()?));
        reject_links(&destination)?;
        fs::create_dir(&destination)?;
        fs::create_dir(destination.join("media"))?;
        // SQLite backup API 包含 WAL 中已提交内容；快照不做自动回收。
        let mut database = Connection::open(destination.join("library.sqlite3"))?;
        {
            let backup = rusqlite::backup::Backup::new(&self.connection, &mut database)?;
            backup.run_to_completion(128, Duration::from_millis(1), None)?;
        }
        drop(database);
        for file in fs::read_dir(self.data.join("media"))? {
            let file = file?;
            reject_links(&file.path())?;
            if file.file_type()?.is_file() && file.file_name().to_string_lossy().len() == 64 {
                fs::copy(
                    file.path(),
                    destination.join("media").join(file.file_name()),
                )?;
            }
        }
        let check = Store::open(&destination)?;
        if check.read()? != before {
            return Err(Error::new("integrity_failed"));
        }
        drop(check);
        fs::write(destination.join("complete"), b"1")?;
        Ok(destination)
    }
}

#[cfg(test)]
mod fault_tests {
    use super::*;
    #[test]
    fn occupied_store_can_retry_after_owner_exits_without_losing_data() {
        let root = std::env::temp_dir().join(format!("shiroha-native-{}", uuid::Uuid::new_v4()));
        let mut owner = Store::open(&root).unwrap();
        let original = json!({"schemaVersion":1,"banks":[],"records":[],"activeBankId":"","wrongBook":{},"favorites":{},"settings":{},"crossPlatformMeta":{}});
        owner.write("initial", 0, &original).unwrap();
        let error = Store::open(&root).err().unwrap();
        assert_eq!(error.code, "storage_in_use");
        assert_eq!(owner.revision().unwrap(), 1);
        assert_eq!(owner.read().unwrap(), Some(original.clone()));
        drop(owner);
        let reopened = Store::open(&root).unwrap();
        assert_eq!(reopened.revision().unwrap(), 1);
        assert_eq!(reopened.read().unwrap(), Some(original));
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sqlite_full_and_read_only_preserve_revision_and_receipts() {
        let root = std::env::temp_dir().join(format!("shiroha-native-{}", uuid::Uuid::new_v4()));
        let mut store = Store::open(&root).unwrap();
        let original = json!({"schemaVersion":1,"banks":[],"records":[],"activeBankId":"","wrongBook":{},"favorites":{},"settings":{},"crossPlatformMeta":{}});
        store.write("initial", 0, &original).unwrap();
        let pages: i64 = store
            .connection
            .pragma_query_value(None, "page_count", |row| row.get(0))
            .unwrap();
        store
            .connection
            .pragma_update(None, "max_page_count", pages)
            .unwrap();
        let mut huge = original.clone();
        huge["settings"]["fixture"] = json!("x".repeat(1024 * 1024));
        assert!(store.write("full", 1, &huge).is_err());
        assert_eq!(store.revision().unwrap(), 1);
        assert_eq!(store.operation("full").unwrap(), None);
        assert_eq!(store.read().unwrap(), Some(original.clone()));
        store
            .connection
            .pragma_update(None, "query_only", true)
            .unwrap();
        assert!(store.write("readonly", 1, &original).is_err());
        assert_eq!(store.operation("readonly").unwrap(), None);
        assert_eq!(store.read().unwrap(), Some(original.clone()));
        drop(store);
        assert_eq!(Store::open(&root).unwrap().read().unwrap(), Some(original));
        fs::remove_dir_all(root).unwrap();
    }
}
