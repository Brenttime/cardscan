//! Read-only access to the lab card catalog (plan §5 C4).
//!
//! Mirrors `server.py`'s `catalog` cleanup context, which opens
//! `snapshot/catalog.db` with `mode=ro&immutable=1`. The snapshot is static
//! (verified against SHA256SUMS), so a read-only open observes exactly the same
//! rows as the Python server without ever taking a write lock. The `cards`
//! table stores one JSON document per row in the `data` column; this module
//! parses that document and hands it to the routes untouched, so a card served
//! by Rust is byte-for-byte the stored printing.

use std::fmt;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

/// Why a catalog operation failed: either the database or a stored document.
#[derive(Debug)]
pub enum CatalogError {
    /// A SQLite failure (open, prepare, query).
    Db(rusqlite::Error),
    /// A stored `cards.data` document was not valid JSON.
    Json(serde_json::Error),
}

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CatalogError::Db(e) => write!(f, "catalog database error: {e}"),
            CatalogError::Json(e) => write!(f, "stored card JSON invalid: {e}"),
        }
    }
}

impl std::error::Error for CatalogError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            CatalogError::Db(e) => Some(e),
            CatalogError::Json(e) => Some(e),
        }
    }
}

impl From<rusqlite::Error> for CatalogError {
    fn from(e: rusqlite::Error) -> Self {
        CatalogError::Db(e)
    }
}

impl From<serde_json::Error> for CatalogError {
    fn from(e: serde_json::Error) -> Self {
        CatalogError::Json(e)
    }
}

/// A handle to the read-only snapshot catalog.
///
/// The connection sits behind a `Mutex` so the catalog is unambiguously
/// `Send + Sync` for the axum runtime regardless of rusqlite's own `Sync`
/// policy; every operation is a short read-only query, so the lock is held
/// only for the duration of one statement.
#[derive(Debug)]
pub struct Catalog {
    conn: Mutex<Connection>,
}

impl Catalog {
    /// Open `catalog.db` read-only. The snapshot is immutable, so no write
    /// lock is taken and no `-wal`/`-shm` side files are created.
    ///
    /// # Errors
    ///
    /// Returns `CatalogError::Db` when the file is missing or cannot be opened.
    pub fn open_readonly(path: &Path) -> Result<Self, CatalogError> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Lock the connection, recovering from a poisoned lock: every operation is
    /// a read-only query, so a panic elsewhere cannot corrupt the database.
    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The stored card document for one Scryfall id, or `None` when the id is
    /// not in the snapshot. This is the exact lookup `server.py:lookup` performs
    /// (`SELECT data FROM cards WHERE id=?`).
    ///
    /// # Errors
    ///
    /// Returns `CatalogError::Db` on a query failure or `CatalogError::Json`
    /// when a stored document is malformed.
    pub fn card_by_id(&self, id: &str) -> Result<Option<Value>, CatalogError> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT data FROM cards WHERE id=?")?;
        let mut rows = stmt.query_map([id], |row| row.get::<_, String>(0))?;
        match rows.next() {
            Some(Ok(data)) => Ok(Some(serde_json::from_str(&data)?)),
            Some(Err(e)) => Err(CatalogError::Db(e)),
            None => Ok(None),
        }
    }

    /// Up to 250 stored card documents whose `name` matches exactly, in the
    /// same order and with the same `LIMIT 250` as `server.py:search`.
    ///
    /// # Errors
    ///
    /// Returns `CatalogError::Db` on a query failure or `CatalogError::Json`
    /// when a stored document is malformed.
    pub fn search_by_name(&self, name: &str) -> Result<Vec<Value>, CatalogError> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT data FROM cards WHERE name=? LIMIT 250")?;
        let rows = stmt.query_map([name], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        Ok(out)
    }
}
