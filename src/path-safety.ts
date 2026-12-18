import { realpath } from 'node:fs/promises';
import path from 'node:path';

export function isInsideDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Resolve existing symlinks while allowing a not-yet-created runs directory. */
export async function realPathOrResolved(directory: string): Promise<string> {
  const resolved = path.resolve(directory);
  try {
    return await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(await realPathOrResolved(parent), path.basename(resolved));
  }
}

export async function isRealPathInside(root: string, target: string): Promise<boolean> {
  const [canonicalRoot, canonicalTarget] = await Promise.all([realPathOrResolved(root), realPathOrResolved(target)]);
  return isInsideDirectory(canonicalRoot, canonicalTarget);
}
