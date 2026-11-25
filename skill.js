import {readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

export const inject = ['skills'];
export function apply(ctx) {
  const path = fileURLToPath(new URL('./skills/dsh-notify/SKILL.md', import.meta.url));
  // Parse only the two plain scalar fields in this bundled, versioned document.
  const doc = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const match = /^---\nname: (dsh-notify)\ndescription: ([^\n]+)\n---\n([\s\S]+)$/.exec(doc);
  if (!match) throw new Error('Invalid bundled dsh-notify skill');
  ctx.skills.register({name: match[1], description: match[2], content: match[3].trim(), source: 'runtime', path, resourceBase: {kind: 'directory', path: dirname(path)}});
}
