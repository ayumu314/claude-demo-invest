// 手動バックアップ: npm run backup
import { backupDb } from '../server/db.js';

const file = backupDb();
console.log(`✅ バックアップしました: ${file}`);
