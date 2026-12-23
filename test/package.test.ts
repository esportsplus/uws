import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';


const CHECKER = join(import.meta.dirname, '..', 'scripts', 'check-package.mjs');

const TARGETS = ['win32_x64', 'darwin_x64', 'darwin_arm64', 'linux_x64', 'linux_arm64', 'linux_x64_musl'];


describe('package check', () => {
    it.each([
        { content: 'binary', files: ['dist/*.node'], name: 'accepts all six packaged binaries', status: 0, targets: TARGETS },
        { content: 'binary', files: ['dist/*.node'], name: 'rejects a Windows-only package', status: 1, targets: ['win32_x64'] },
        { content: 'binary', files: ['build'], name: 'rejects binaries excluded from the package', status: 1, targets: TARGETS },
        { content: '', files: ['dist/*.node'], name: 'rejects empty binaries', status: 1, targets: TARGETS }
    ])('$name', ({ content, files, status, targets }) => {
        let directory = mkdtempSync(join(tmpdir(), 'uws-package-check-'));

        try {
            mkdirSync(join(directory, 'dist'));
            writeFileSync(join(directory, 'package.json'), JSON.stringify({ files, name: 'uws-package-check', version: '1.0.0' }));

            for (let target of targets) {
                writeFileSync(join(directory, 'dist', `uws_${target}_147.node`), content);
            }

            let result = spawnSync(process.execPath, [CHECKER], { cwd: directory, encoding: 'utf8' });

            expect(result.status, result.stderr).toBe(status);
            expect(status ? result.stderr : result.stdout).toContain('[uws/check-package]');
        }
        finally {
            rmSync(directory, { force: true, recursive: true });
        }
    }, 30000);
});
