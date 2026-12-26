import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS actors (
      id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
      name TEXT NOT NULL, email TEXT UNIQUE, password_hash TEXT,
      capacity INTEGER NOT NULL DEFAULT 0 CHECK(capacity BETWEEN 0 AND 20),
      lat REAL, lng REAL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES actors(id),
      restaurant_id TEXT NOT NULL REFERENCES actors(id), rider_id TEXT REFERENCES actors(id),
      status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
      total_cents INTEGER NOT NULL CHECK(total_cents>0), paid INTEGER NOT NULL DEFAULT 0,
      items TEXT NOT NULL DEFAULT '[]', pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL,
      dropoff_lat REAL NOT NULL, dropoff_lng REAL NOT NULL, address TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      accepted_at INTEGER, ready_at INTEGER, assigned_at INTEGER, picked_up_at INTEGER, delivered_at INTEGER,
      idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      UNIQUE(customer_id,idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS order_rider_status ON orders(rider_id,status);
    CREATE INDEX IF NOT EXISTS order_customer ON orders(customer_id,created_at);
    CREATE INDEX IF NOT EXISTS order_restaurant ON orders(restaurant_id,created_at);
    CREATE TABLE IF NOT EXISTS rider_locations (
      geo_id INTEGER PRIMARY KEY, rider_id TEXT NOT NULL UNIQUE REFERENCES actors(id),
      lat REAL NOT NULL,lng REAL NOT NULL,last_seen INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS rider_geo USING rtree(geo_id,min_lat,max_lat,min_lng,max_lng);
    CREATE INDEX IF NOT EXISTS location_last_seen ON rider_locations(last_seen);
    CREATE TRIGGER IF NOT EXISTS geo_insert AFTER INSERT ON rider_locations BEGIN
      INSERT INTO rider_geo VALUES(new.geo_id,new.lat,new.lat,new.lng,new.lng);
    END;
    CREATE TRIGGER IF NOT EXISTS geo_update AFTER UPDATE OF lat,lng ON rider_locations BEGIN
      UPDATE rider_geo SET min_lat=new.lat,max_lat=new.lat,min_lng=new.lng,max_lng=new.lng WHERE geo_id=new.geo_id;
    END;
    CREATE TRIGGER IF NOT EXISTS geo_delete AFTER DELETE ON rider_locations BEGIN
      DELETE FROM rider_geo WHERE geo_id=old.geo_id;
    END;
    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      rider_id TEXT NOT NULL REFERENCES actors(id), status TEXT NOT NULL CHECK(status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, accepted_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS offer_pending_unique ON offers(order_id) WHERE status='PENDING';
    CREATE UNIQUE INDEX IF NOT EXISTS offer_accepted_unique ON offers(order_id) WHERE status='ACCEPTED';
    CREATE INDEX IF NOT EXISTS rider_offer_status ON offers(rider_id,status,expires_at);
    CREATE INDEX IF NOT EXISTS order_offer_history ON offers(order_id,rider_id,expires_at);
    CREATE TABLE IF NOT EXISTS dispatch_jobs (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS job_due ON dispatch_jobs(due_at);
    CREATE TABLE IF NOT EXISTS payment_events (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), amount_cents INTEGER NOT NULL,
      received_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL REFERENCES orders(id),
      kind TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_event_seq ON order_events(order_id,seq);
  `);
  return db;
}

// No await is permitted inside the transaction. BEGIN IMMEDIATE obtains the single
// writer lock before reading shared state, including across processes on one volume.
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function orderEvent(db, orderId, kind, data = {}) {
  db.prepare('INSERT INTO order_events(order_id,kind,data,created_at) VALUES(?,?,?,?)')
    .run(orderId,kind,JSON.stringify(data),Date.now());
}
