import { exportEvidence } from './evidence/store.mjs';

try {
  if (process.argv.length !== 3) throw new Error('Missing run_id');
  console.log('已导出脱敏证据', exportEvidence(process.argv[2]));
} catch {
  console.error('导出失败。请检查运行编号、证据文件完整性和目录权限。用法为 npm run quic:export -- <run_id>');
  process.exitCode = 1;
}
