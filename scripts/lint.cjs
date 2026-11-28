// فحص صياغة كل ملفات JS في js/ عبر node --check (بلا اعتماديات).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.js')) files.push(p);
  }
}) (path.join(root, 'js'));

let failed = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`SYNTAX ERROR ${path.relative(root, f)}:\n${err.stderr?.toString() || err.message}`);
  }
}
console.log(failed ? `${failed} file(s) failed syntax check` : `OK: ${files.length} JS files pass node --check`);
process.exit(failed ? 1 : 0);
