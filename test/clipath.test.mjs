import test from 'node:test';
import assert from 'node:assert/strict';
import { validCliPath } from '../src/web/server.js';

test('dashboard only accepts a local claude CLI path', () => {
  for (const ok of ['', 'claude', '/usr/local/bin/claude', 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd', 'C:\\Program Files\\Claude\\claude.exe']) assert.equal(validCliPath(ok), true, ok);
  for (const bad of ['C:\\Windows\\System32\\calc.exe', '\\\\host\\share\\claude.cmd', '//host/claude', 'C:\\%TEMP%\\claude.cmd', '/tmp/claude;rm -rf', 'claude.bat', 'notclaude', 42]) assert.equal(validCliPath(bad), false, String(bad));
});
