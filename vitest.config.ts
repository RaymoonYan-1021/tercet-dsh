import { defineConfig } from 'vitest/config'
// 测试文件并排跑，每个文件一个进程、各用各的临时数据目录（scripts/test-setup.mjs），互不相干。
// 并排的个数封顶：真的 git、真的 PowerShell 很占进程，开太多互相拖慢，按时间算的考题会被拖过线。
// 想一个一个跑（查一个文件为什么挂时）：node scripts/test.mjs --no-file-parallelism
export default defineConfig({ test: { testTimeout: 120_000, hookTimeout: 120_000, pool: 'forks', poolOptions: { forks: { maxForks: 4, minForks: 1 } }, setupFiles: ['./scripts/test-setup.mjs'] } })
