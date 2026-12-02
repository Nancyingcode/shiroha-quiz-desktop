use super::{items, Answer};
use crate::error::{Error, Result};
use rusqlite::Connection;
use serde_json::{json, Value};

fn exists(snapshot: &Value, bank: &str, question: &str) -> bool {
    snapshot["banks"]
        .as_array()
        .and_then(|banks| banks.iter().find(|b| b["id"] == bank))
        .and_then(|bank| bank["questions"].as_array())
        .is_some_and(|items| items.iter().any(|item| item["id"] == question))
}

pub(super) fn touch_bank(snapshot: &mut Value, id: &str, updated: Value) -> Result<()> {
    let bank = items(snapshot, "banks")?
        .iter_mut()
        .find(|b| b["id"] == id)
        .ok_or_else(|| Error::new("revision_conflict"))?;
    bank["updatedAt"] = updated;
    Ok(())
}

pub(super) fn prepend_record(snapshot: &mut Value, record: Value) -> Result<()> {
    let records = items(snapshot, "records")?;
    if let Some(existing) = records.iter().find(|r| r["id"] == record["id"]) {
        if existing != &record {
            return Err(Error::new("revision_conflict"));
        }
    } else {
        records.insert(0, record);
    }
    Ok(())
}

pub(super) fn apply_field(
    snapshot: &mut Value,
    path: &[String],
    before: &[Value],
    after: Vec<Value>,
) -> Result<()> {
    let Some((key, parents)) = path.split_last() else {
        return Err(Error::new("invalid_input"));
    };
    if path.len() > 4
        || matches!(path[0].as_str(), "banks" | "records" | "schemaVersion")
        || before.len() > 1
        || after.len() > 1
        || path
            .iter()
            .any(|k| matches!(k.as_str(), "__proto__" | "constructor" | "prototype"))
    {
        return Err(Error::new("invalid_input"));
    }
    let navigation = path == ["activeBankId"]
        || path == ["settings", "practiceScope"]
        || (path.len() == 3 && path[0] == "settings" && path[1] == "practiceProgressV58916");
    let mut item = snapshot;
    for part in parents {
        let obj = item
            .as_object_mut()
            .ok_or_else(|| Error::new("revision_conflict"))?;
        item = obj.entry(part).or_insert_with(|| json!({}));
    }
    let obj = item
        .as_object_mut()
        .ok_or_else(|| Error::new("revision_conflict"))?;
    if !navigation && obj.get(key) != before.first() && obj.get(key) != after.first() {
        return Err(Error::new("revision_conflict"));
    }
    match after.into_iter().next() {
        Some(value) => {
            obj.insert(key.clone(), value);
        }
        None => {
            obj.remove(key);
        }
    }
    Ok(())
}

pub(super) fn favorite(
    snapshot: &mut Value,
    bank: &str,
    question: &str,
    enabled: bool,
    metadata: Option<Value>,
) -> Result<()> {
    if enabled && !exists(snapshot, bank, question) {
        return Err(Error::new("revision_conflict"));
    }
    let ids = snapshot["favorites"]
        .as_object_mut()
        .ok_or_else(|| Error::new("corrupt_data"))?
        .entry(bank)
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| Error::new("invalid_input"))?;
    if enabled {
        if !ids.iter().any(|id| id == question) {
            ids.push(json!(question));
        }
    } else {
        ids.retain(|id| id != question);
    }
    if metadata.is_none()
        && snapshot["crossPlatformMeta"]
            .get("favoriteQuestions")
            .is_none()
    {
        return Ok(());
    }
    let meta = &mut snapshot["crossPlatformMeta"]["favoriteQuestions"];
    if enabled && metadata.is_some() && meta.is_null() {
        *meta = json!({});
    }
    if let Some(banks) = meta.as_object_mut() {
        if enabled {
            if let Some(value) = metadata {
                banks
                    .entry(bank)
                    .or_insert_with(|| json!({}))
                    .as_object_mut()
                    .ok_or_else(|| Error::new("invalid_input"))?
                    .entry(question)
                    .or_insert(value);
            }
        } else if let Some(entries) = banks.get_mut(bank).and_then(Value::as_object_mut) {
            entries.remove(question);
        }
    }
    Ok(())
}

fn count(value: &Value, key: &str) -> Result<i64> {
    let field = &value[key];
    if field.is_null() {
        return Ok(0);
    }
    field
        .as_i64()
        .or_else(|| field.as_str()?.parse().ok())
        .filter(|n| *n >= 0 && *n < i64::MAX)
        .ok_or_else(|| Error::new("invalid_input"))
}

fn iso_time(db: &Connection, timestamp: i64) -> Result<String> {
    db.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1 / 1000.0,'unixepoch')",
        [timestamp],
        |row| row.get(0),
    )
    .map_err(|_| Error::new("invalid_input"))
}

const REVIEW_INTERVAL_DAYS: [i64; 7] = [1, 1, 3, 7, 14, 30, 60];
const MILLISECONDS_PER_DAY: i64 = 86_400_000;

// 主机按提交顺序更新错题，复习级别与 Web 的 saved-questions.js 共用同一套业务规则。
pub(crate) fn apply_answer(snapshot: &mut Value, action: &Answer, db: &Connection) -> Result<()> {
    if action.action_id.is_empty() || action.action_id.len() > 256 {
        return Err(Error::new("invalid_input"));
    }
    if !exists(snapshot, &action.bank_id, &action.question_id) {
        return Ok(());
    }
    let book = snapshot["wrongBook"]
        .as_object_mut()
        .ok_or_else(|| Error::new("invalid_input"))?;
    if action.correct && !book.contains_key(&action.bank_id) {
        return Ok(());
    }
    let entries = book
        .entry(&action.bank_id)
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| Error::new("invalid_input"))?;
    let pos = entries
        .iter()
        .position(|e| e == &action.question_id || e["id"] == action.question_id);
    let entry = match pos {
        Some(index) => &mut entries[index],
        None if action.correct => return Ok(()),
        None => {
            entries.push(json!({}));
            entries
                .last_mut()
                .ok_or_else(|| Error::new("invalid_input"))?
        }
    };
    if entry.is_string() {
        *entry = json!({"wrongCount":1});
    }
    let obj = entry
        .as_object_mut()
        .ok_or_else(|| Error::new("invalid_input"))?;
    for key in [
        "wrongCount",
        "rightCount",
        "reviewRightCount",
        "streakCorrectCount",
        "reviewLevel",
        "timestamp",
    ] {
        obj.entry(key).or_insert(json!(0));
    }
    for key in [
        "lastWrongAt",
        "lastCorrectAt",
        "lastReviewedAt",
        "nextReviewAt",
    ] {
        obj.entry(key).or_insert(json!(""));
    }
    obj.entry("id").or_insert_with(|| json!(action.question_id));
    obj.entry("lastAnswer").or_insert_with(|| json!([]));
    obj.entry("source").or_insert_with(|| json!("web"));
    let iso = iso_time(db, action.timestamp)?;
    let level = if action.correct {
        for key in ["rightCount", "reviewRightCount", "streakCorrectCount"] {
            entry[key] = json!(count(entry, key)? + 1);
        }
        let mastered = count(entry, "streakCorrectCount")? >= 2;
        entry["lastCorrectAt"] = json!(iso);
        entry["status"] = json!(if mastered { "已掌握" } else { "复习中" });
        let previous = count(entry, "reviewLevel")?;
        if mastered {
            (previous + 1).max(2)
        } else {
            previous.max(1)
        }
    } else {
        entry["wrongCount"] = json!(count(entry, "wrongCount")? + 1);
        for key in ["rightCount", "reviewRightCount", "streakCorrectCount"] {
            entry[key] = json!(0);
        }
        entry["source"] = json!("web");
        entry["lastWrongAt"] = json!(iso);
        entry["lastAnswer"] = json!(action.answer);
        entry["status"] = json!("未掌握");
        0
    };
    let days = REVIEW_INTERVAL_DAYS[(level as usize).min(REVIEW_INTERVAL_DAYS.len() - 1)];
    let next = action
        .timestamp
        .checked_add(days * MILLISECONDS_PER_DAY)
        .ok_or_else(|| Error::new("invalid_input"))?;
    entry["timestamp"] = json!(action.timestamp);
    entry["reviewLevel"] = json!(level);
    entry["lastReviewedAt"] = json!(iso);
    entry["nextReviewAt"] = json!(iso_time(db, next)?);
    Ok(())
}
