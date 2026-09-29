import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

export interface FileMapEntry {
    path: string;
    content: string;
}

/**
 * Writes a set of generated files under `root`, refusing any path that would
 * escape it (`..`, absolute paths). Returns the absolute root.
 */
export async function writeFileMap(root: string, files: FileMapEntry[]): Promise<string> {
    const base = resolve(root);
    await mkdir(base, { recursive: true });
    for (const file of files) {
        const target = resolve(base, file.path);
        if (target !== base && !target.startsWith(base + sep)) throw new Error(`Refusing to write outside ${base}: ${file.path}`);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.content, 'utf8');
    }
    return base;
}
