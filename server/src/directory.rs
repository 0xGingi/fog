//! Key transparency: the append-only log of which account each @username belongs to (format in
//! core/src/kt.rs). Clients hold the whole log, so an entry can't be changed, hidden or shown to only
//! some people without someone's app noticing.
// ponytail: every client downloads the full log (64 bytes per username change, ever). Fine to a few
// hundred thousand changes; past that, serve Merkle proofs over the same entries.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use fog_core::kt;
use rusqlite::{Connection, OptionalExtension, Result, params};
use serde_json::{Value, json};

const PAGE: i64 = 4096;

pub struct Directory {
    secret: Vec<u8>,
    public: [u8; 32],
}

impl Directory {
    /// Load the log (creating it), and publish any username it doesn't have right: all of them the
    /// first time, or those changed while an older server ran on this database.
    pub fn open(db: &Connection) -> Result<Self> {
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS kt(
               seq INTEGER PRIMARY KEY, idx BLOB NOT NULL, com BLOB NOT NULL, head BLOB NOT NULL,
               name TEXT, id TEXT, nonce BLOB);
             CREATE INDEX IF NOT EXISTS kt_name ON kt(name, seq);",
        )?;
        let saved: Option<Vec<u8>> = db.query_row("SELECT value FROM server_keys WHERE name='kt_vrf'", [], |r| r.get(0)).optional()?;
        let secret = match saved {
            Some(s) => s,
            None => {
                let s = kt::secret(rand::random()).to_vec();
                db.execute("INSERT INTO server_keys(name, value) VALUES('kt_vrf', ?)", [&s])?;
                s
            }
        };
        let public = kt::public(&secret).expect("directory key");
        let dir = Directory { secret, public };
        let tx = db.unchecked_transaction()?;
        let stale: Vec<String> = tx
            .prepare(
                "SELECT name FROM kt k WHERE id<>'' AND seq=(SELECT max(seq) FROM kt WHERE name=k.name)
                 AND NOT EXISTS(SELECT 1 FROM accounts WHERE username=k.name AND id=k.id)",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_>>()?;
        for name in stale {
            dir.append(&tx, &name, "")?;
        }
        let missing: Vec<(String, String)> = tx
            .prepare(
                "SELECT lower(username), id FROM accounts a WHERE username IS NOT NULL
                 AND id IS NOT (SELECT id FROM kt WHERE name=lower(a.username) ORDER BY seq DESC LIMIT 1) ORDER BY created, id",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_>>()?;
        for (name, id) in missing {
            dir.append(&tx, &name, &id)?;
        }
        tx.commit()?;
        Ok(dir)
    }

    fn at(&self, db: &Connection, seq: i64) -> Result<[u8; 32]> {
        if seq == 0 {
            return Ok(kt::genesis(&self.public));
        }
        db.query_row("SELECT head FROM kt WHERE seq=?", [seq], |r| r.get(0))
    }
    fn size(&self, db: &Connection) -> Result<i64> {
        db.query_row("SELECT coalesce(max(seq), 0) FROM kt", [], |r| r.get(0))
    }

    /// Publish that `name` now belongs to `id`, or to nobody (""). Call it in the transaction that makes it so.
    pub fn append(&self, db: &Connection, name: &str, id: &str) -> Result<()> {
        let n = self.size(db)?;
        let (idx, _) = kt::prove(&self.secret, name).expect("directory key");
        let nonce: [u8; 32] = rand::random();
        let com = kt::commit(&nonce, id);
        let head = kt::extend(self.at(db, n)?, &[idx, com].concat());
        db.execute("INSERT INTO kt(seq, idx, com, head, name, id, nonce) VALUES(?, ?, ?, ?, ?, ?, ?)", params![n + 1, idx, com, head, name, id, nonce])?;
        Ok(())
    }

    /// An account is gone: its entries stay in the log, but what they stood for is forgotten.
    pub fn forget(&self, db: &Connection, id: &str, name: Option<&str>) -> Result<()> {
        if let Some(name) = name {
            self.append(db, name, "")?;
        }
        // Their name is free now, so nothing recorded under it is needed any more either.
        db.execute("UPDATE kt SET name=NULL, id=NULL, nonce=NULL WHERE id=?1 OR name=?2", params![id, name])?;
        Ok(())
    }

    /// What a client needs to check in its own copy of the log that `name` belongs to who we say.
    pub fn proof(&self, db: &Connection, name: &str) -> Result<Value> {
        let nonce: Option<[u8; 32]> = db.query_row("SELECT nonce FROM kt WHERE name=? ORDER BY seq DESC LIMIT 1", [name], |r| r.get(0)).optional()?;
        let (_, proof) = kt::prove(&self.secret, name).expect("directory key");
        Ok(json!({"n": self.size(db)?, "proof": B64.encode(proof), "nonce": nonce.map(|n| B64.encode(n))}))
    }

    /// Entries after the first `from`, and the head once they're appended.
    pub fn log(&self, db: &Connection, from: i64) -> Result<Value> {
        let n = self.size(db)?;
        // Someone who already has more than there is hears so (`n`); there's nothing to send them.
        let from = from.clamp(0, n);
        let mut entries: Vec<u8> = Vec::new();
        let mut st = db.prepare_cached("SELECT idx, com FROM kt WHERE seq>? ORDER BY seq LIMIT ?")?;
        let mut rows = st.query(params![from, PAGE])?;
        while let Some(r) = rows.next()? {
            entries.extend(r.get::<_, [u8; 32]>(0)?);
            entries.extend(r.get::<_, [u8; 32]>(1)?);
        }
        let head = self.at(db, from + (entries.len() / kt::ENTRY) as i64)?;
        Ok(json!({"n": n, "pk": B64.encode(self.public), "head": B64.encode(head), "entries": B64.encode(entries)}))
    }

    /// For the owner of `name` to check nobody else was ever given it meanwhile: how to open the
    /// entries that are theirs, or that say it was released.
    pub fn mine(&self, db: &Connection, me: &str, name: &str) -> Result<Value> {
        let current: Option<String> = db.query_row("SELECT username FROM accounts WHERE id=?", [me], |r| r.get(0)).optional()?.flatten();
        let mut st = db.prepare_cached("SELECT seq, id='', nonce FROM kt WHERE name=? AND id IN (?, '') ORDER BY seq DESC LIMIT 100")?;
        let opens: Vec<Value> = st
            .query_map([name, me], |r| Ok(json!({"seq": r.get::<_, i64>(0)?, "released": r.get::<_, bool>(1)?, "nonce": B64.encode(r.get::<_, [u8; 32]>(2)?)})))?
            .collect::<Result<_>>()?;
        let (_, proof) = kt::prove(&self.secret, name).expect("directory key");
        Ok(json!({"username": current, "proof": B64.encode(proof), "opens": opens}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn latest(db: &Connection, name: &str) -> Option<String> {
        db.query_row("SELECT id FROM kt WHERE name=? ORDER BY seq DESC LIMIT 1", [name], |r| r.get(0)).optional().unwrap()
    }

    #[test]
    fn the_log_follows_the_accounts_and_never_rewrites() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE server_keys(name TEXT PRIMARY KEY, value BLOB NOT NULL);
             CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE, created INTEGER);
             INSERT INTO accounts VALUES('A', 'alice', 1), ('B', 'bob', 2), ('C', NULL, 3);",
        )
        .unwrap();
        let dir = Directory::open(&db).unwrap();
        assert_eq!((dir.size(&db).unwrap(), latest(&db, "alice"), latest(&db, "bob")), (2, Some("A".into()), Some("B".into())));
        let before = dir.log(&db, 0).unwrap();
        // Reopening publishes nothing new and keeps the key.
        let dir = Directory::open(&db).unwrap();
        assert_eq!(dir.log(&db, 0).unwrap(), before);

        // An older server changed names meanwhile: B's went to C, and A's was dropped.
        db.execute_batch("UPDATE accounts SET username=NULL WHERE id<>'C'; UPDATE accounts SET username='bob' WHERE id='C';").unwrap();
        let dir = Directory::open(&db).unwrap();
        assert_eq!((latest(&db, "alice"), latest(&db, "bob")), (Some("".into()), Some("C".into())));

        // What clients compute from the pages is the head we claim.
        let raw = |v: &Value| B64.decode(v.as_str().unwrap()).unwrap();
        let all = dir.log(&db, 0).unwrap();
        let entries = raw(&all["entries"]);
        assert!(entries.starts_with(&raw(&before["entries"])), "append-only");
        assert_eq!(kt::extend(kt::genesis(&dir.public), &entries).to_vec(), raw(&all["head"]));
        let n = all["n"].as_i64().unwrap();
        assert_eq!(dir.log(&db, n + 5).unwrap()["n"], n, "a client ahead of us learns our size");

        // Deleting an account leaves its entries, unreadable, and the name free.
        dir.forget(&db, "C", Some("bob")).unwrap();
        assert_eq!(dir.size(&db).unwrap(), n + 1);
        assert_eq!(latest(&db, "bob"), None);
        let left: i64 = db.query_row("SELECT count(*) FROM kt WHERE id='C'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        assert!(raw(&dir.log(&db, 0).unwrap()["entries"]).starts_with(&entries));
        assert_eq!(dir.mine(&db, "A", "alice").unwrap()["opens"].as_array().unwrap().len(), 2);
    }
}
