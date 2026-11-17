import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Schema } from 'effect';

/**
 * The workspace's lockfile, from `pnpm-lock.yaml`, decoded by `schema`. pnpm writes two YAML
 * documents there: the lockfile of the pnpm release `packageManager` names, then the workspace's
 * own.
 */
export function workspaceLockfile<T>(root: string, schema: Schema.Decoder<T>): T {
  const [, workspace] = Schema.decodeUnknownSync(Schema.Tuple([Schema.Unknown, schema]))(
    Bun.YAML.parse(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8')),
  );
  return workspace;
}
