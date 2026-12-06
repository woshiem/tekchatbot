const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');

let client = null;
let db = null;

async function connect() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set in .env');

  const dbName = process.env.MONGODB_DB || 'aichatsaas';

  client = new MongoClient(uri);
  await client.connect();
  db = client.db(dbName);

  // Indexes
  await db.collection('users').createIndex({ id: 1 }, { unique: true });
  await db.collection('users').createIndex({ email: 1 }, { unique: true });
  await db.collection('conversations').createIndex({ id: 1 }, { unique: true });
  await db.collection('conversations').createIndex({ userId: 1, updatedAt: -1 });
  await db.collection('settings').createIndex({ key: 1 }, { unique: true });
  await db.collection('coupons').createIndex({ code: 1 }, { unique: true });
  await db.collection('coupons').createIndex({ redeemed: 1, createdAt: -1 });
  await db.collection('ledger').createIndex({ userId: 1, at: -1 });
  // Güvenlik olayları 30 gün sonra kendiliğinden silinir
  // Kayıt sınırı: IP özeti 48 saat sonra kendiliğinden silinir
  await db.collection('registrations').createIndex({ at: 1 }, { expireAfterSeconds: 48 * 3600 });
  await db.collection('registrations').createIndex({ ipHash: 1, at: -1 });

  console.log(`MongoDB connected → ${dbName}`);

  // Auto-migrate from JSON files if collections are empty
  await migrateFromJSON();

  return db;
}

async function migrateFromJSON() {
  const dataDir = path.join(__dirname, '../../data');
  const tryMigrate = async (file, collection) => {
    const filePath = path.join(dataDir, file);
    if (!fs.existsSync(filePath)) return;
    const count = await db.collection(collection).countDocuments();
    if (count > 0) return;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(data) && data.length > 0) {
        await db.collection(collection).insertMany(data);
        console.log(`Migrated ${data.length} docs from ${file} → ${collection}`);
      }
    } catch (err) {
      console.warn(`Migration warning for ${file}:`, err.message);
    }
  };
  await tryMigrate('users.json',         'users');
  await tryMigrate('conversations.json', 'conversations');
}

function getDB() {
  if (!db) throw new Error('MongoDB not connected. Call connect() first.');
  return db;
}

module.exports = { connect, getDB };
