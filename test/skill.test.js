import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject } from '../skill.js';

test('Skill registers its bundled instructions without an agent tool', () => {
  assert.deepEqual(inject, ['skills']);
  let skill;
  apply({skills: {register: value => { skill = value; }}});
  assert.equal(skill.name, 'dsh-notify');
  assert.ok(skill.description.includes('WebUI'));
  assert.match(skill.content, /--dedupe-key/);
  assert.ok(!skill.content.startsWith('---'));
  assert.ok(skill.path.endsWith('/skills/dsh-notify/SKILL.md'));
});
