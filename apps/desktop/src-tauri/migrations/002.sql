BEGIN IMMEDIATE;
CREATE TABLE library_generation(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
INSERT INTO library_generation VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE entry_revisions(category TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(category,id));
INSERT INTO entry_revisions SELECT category,entries.id,metadata.revision FROM entries CROSS JOIN metadata;
CREATE TABLE study_actions(id TEXT PRIMARY KEY,digest TEXT NOT NULL);
PRAGMA user_version=2;
COMMIT;
