/**
 * 没点名要 Word、Excel 这类文件，就不许为了写文档去开 Office、加载 office 技能、用脚本做文件（office.ts）。守住四件事：
 *  1. 换着写法去做都拦，帮手也一样；真出过的一次（104 步）里的关键几步，一步一步都在这里；
 *  2. 他点了名就放行；引用来的、代码块里的、引号里的、他说不要的，不算点名；
 *  3. 正经的开发活、只读一份现成的，一条都没误拦；
 *  4. 拦下时说的是写死的一句，日志里没有他的话。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { clausesOf } from './consent.js'
import { apply } from './index.js'
import { log } from './log.js'
import { Folder, KEEP_DOC, namedIn, officeUse, opensBrowser, released, rewrites, USE_DOC, type Kind } from './office.js'
import type { ThreadsService } from './service.js'
import { fakeHost, MemoryTable } from './testing/fake-host.js'
import { text } from './testing/read.js'
import { INSERT_DOC, NEW_DOC, REPLACE_DOC } from './util.js'

const top = mkdtempSync(join(tmpdir(), 'tercet-dsh-office-'))
afterAll(() => rmSync(top, { recursive: true, force: true }))
/** 一份副本和用户那边的项目文件夹；files 里的两边都有，own 里的只在副本里（分支自己写的）。 */
function folders(files: Record<string, string> = {}, own: Record<string, string> = {}): { copy: string; live: string } {
  const root = mkdtempSync(join(top, 'f-')), copy = join(root, 'copy'), live = join(root, 'live')
  for (const dir of [copy, live]) mkdirSync(dir)
  const put = (dir: string, all: Record<string, string>): void => { for (const [name, text] of Object.entries(all)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text) } }
  put(live, files); put(copy, { ...files, ...own })
  return { copy, live }
}
type Step = [tool: string, args: Record<string, unknown>]
const pwsh = (command: string): Step => ['pwsh', { command }], bash = (command: string): Step => ['bash', { command }]
const write = (file_path: string, content: string): Step => ['write', { file_path, content }], edit = (file_path: string, new_string: string): Step => ['edit', { file_path, old_string: 'x', new_string }]
const use = (f: { copy: string; live: string }, [name, args]: Step): Kind | undefined => officeUse({ name, args, cwd: f.copy }, new Folder(f.copy, f.live))
const show = ([name, args]: Step): string => name + ' ' + JSON.stringify(args).slice(0, 200)

/** 它那次写出来的那种脚本。 */
const BUILD = 'import os\nfrom docx import Document\nfrom docx.shared import Pt\nOUT = os.path.join("out", "文章.docx")\ndoc = Document()\ndoc.add_heading("标题", 0)\ndoc.save(OUT)\n'
const READ_ONLY = 'from docx import Document\ndoc = Document("合同.docx")\nprint("\\n".join(p.text for p in doc.paragraphs))\n'
const PYTHON = 'D:\\dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe'

/** 一个只放文章的文件夹：不是写代码的项目。 */
const plain = folders({ '资料.md': '# 资料', '数据.xlsx': 'x', '合同.docx': 'x' }, { '.build/build_doc.py': BUILD, 'read.py': READ_ONLY, 'open.ps1': '$w = New-Object -ComObject Word.Application', 'open.bat': 'start winword a.docx', 'plain.py': 'print(1)', 'my tools/make it.py': BUILD })

const BLOCKED: Array<[Kind, Step]> = [
  // 启动
  ['word', pwsh('winword')], ['word', pwsh('WINWORD.EXE /q 文章.docx')], ['word', pwsh('& "C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE" /safe')], ['sheet', pwsh('excel')], ['slides', pwsh('powerpnt x.pptx')],
  ['note', pwsh('notepad 文章.md')], ['note', pwsh('notepad.exe')], ['note', pwsh('Start-Process notepad')], ['note', pwsh('write.exe a.rtf')], ['note', bash('notepad a.txt &')], ['note', pwsh('wordpad')],
  ['suite', pwsh('wps')], ['suite', pwsh('& "C:\\Program Files (x86)\\Kingsoft\\WPS Office\\ksolaunch.exe"')], ['suite', pwsh('soffice --version')], ['suite', bash('soffice --headless --convert-to pdf out.docx')], ['suite', bash('"/c/Program Files/LibreOffice/program/soffice.exe" --headless --convert-to pdf a.docx')],
  ['suite', pwsh('$s = "C:\\Program Files\\LibreOffice\\program\\soffice.exe"; & $s --headless --convert-to pdf out.docx')], ['suite', pwsh('$p = Find-It; & $p --headless --convert-to pdf --outdir . out.docx')], ['word', pwsh('$w = "C:\\Office\\WINWORD.EXE"\nStart-Process -FilePath $w')], ['suite', bash('S="C:/LibreOffice/program/soffice.exe"; "$S" --version')],
  ['word', pwsh('Start-Process winword')], ['word', pwsh('Start-Process -FilePath "winword.exe" -ArgumentList "/q"')], ['word', pwsh('Start-Process -WindowStyle Hidden winword')], ['word', pwsh('saps winword')], ['word', pwsh('start winword')], ['word', pwsh('cmd /c start winword')], ['word', pwsh('cmd /c "start winword a.docx"')], ['word', pwsh('cmd.exe /c start "" winword')],
  ['word', pwsh('powershell -NoProfile -Command "Start-Process winword"')], ['word', pwsh('[System.Diagnostics.Process]::Start("winword")')], ['word', pwsh('git status; winword')], ['word', pwsh('if ($true) { winword }')], ['sheet', pwsh('$p = excel')],
  ['word', pwsh('Invoke-Item 文章.docx')], ['word', pwsh('ii .\\out\\文章.docx')], ['word', pwsh('Start-Process "C:\\my docs\\文章 1.docx"')], ['sheet', pwsh('start 数据.xlsx')], ['slides', pwsh('explorer .\\a.pptx')], ['word', pwsh('docx2pdf 文章.docx')], ['word', pwsh('.\\文章.docx')], ['word', pwsh('& ".\\文章.docx"')], ['word', bash('start a.docx')],
  // 自动化接口
  ['word', pwsh('$word = New-Object -ComObject Word.Application\n$word.Visible = $false\n$doc = $word.Documents.Open("$PWD\\文章.docx")')], ['word', pwsh('$w = New-Object -ComObject "Word.Application"')], ['sheet', pwsh('New-Object -Com Excel.Application')], ['slides', pwsh("$p = New-Object -ComObject 'PowerPoint.Application'")], ['suite', pwsh('New-Object -ComObject KWPS.Application')],
  ['word', pwsh('$t = [type]::GetTypeFromProgID("Word.Application"); $w = [Activator]::CreateInstance($t)')], ['word', pwsh('[Activator]::CreateInstance([type]::GetTypeFromProgID("Word.Application"))')], ['word', pwsh('$n = "Word.Application"; $w = New-Object -ComObject $n')], ['word', pwsh('powershell -Command "$w = New-Object -ComObject Word.Application; $w.Quit()"')],
  ['word', pwsh('Add-Type -AssemblyName Microsoft.Office.Interop.Word; $w = New-Object Microsoft.Office.Interop.Word.ApplicationClass')],
  ['word', pwsh('python -c "import win32com.client as w; w.Dispatch(\'Word.Application\')"')], ['sheet', pwsh("@'\nimport comtypes.client\nx = comtypes.client.CreateObject('Excel.Application')\n'@ | python -")], ['word', write('a.vbs', 'Set w = CreateObject("Word.Application")')], ['word', write('a.ps1', '$w = New-Object -ComObject Word.Application')],
  // 技能
  ['suite', ['skill', { name: 'office' }]], ['word', ['skill', { name: 'office-docx' }]], ['sheet', ['skill', { name: 'office-xlsx' }]], ['slides', ['skill', { name: 'office-pptx' }]], ['word', ['skill', { name: 'docx' }]], ['suite', ['skill', { name: ' Office ' }]], ['word', ['skill', { name: 'document-skills:docx' }]],
  // 脚本：写在命令里的
  ['word', pwsh(`@'\n${BUILD}'@ | python -`)], ['word', pwsh(`$code = @'\n${BUILD}'@\n$code | & "${PYTHON}" -`)], ['word', pwsh(`@"\nfrom docx import Document\nprint('ok')\n"@ | & ${PYTHON} -`)], ['word', pwsh('python -c "import docx; print(docx.__version__)"')], ['word', bash(`python - <<'EOF'\n${BUILD}EOF`)], ['word', bash('python3 -c "from docx import Document; d = Document(); d.save(\'a.docx\')"')],
  ['word', pwsh(`Set-Content build.py @'\n${BUILD}'@`)], ['word', bash(`cat > build.py <<'EOF'\n${BUILD}EOF`)], ['word', bash('node -e "const d = require(\'docx\'); d.Packer.toBuffer(new d.Document({}))"')], ['sheet', pwsh('python -c "import pandas as pd; pd.DataFrame([1]).to_excel(\'a.xlsx\')"')],
  ['word', pwsh('pandoc 文章.md -o 文章.docx')], ['word', pwsh('pandoc -t docx 文章.md > a')], ['slides', bash('pandoc a.md --output=a.pptx')], ['pdf', pwsh('pandoc a.md -o a.pdf')], ['pdf', pwsh('msedge --headless --print-to-pdf=a.pdf a.html')], ['sheet', pwsh('Import-Csv a.csv | Export-Excel a.xlsx')],
  ['word', pwsh('pip install python-docx')], ['word', pwsh('.venv\\Scripts\\python.exe -m pip install python-docx lxml')], ['sheet', bash('pip install -U openpyxl')], ['word', bash('npm i docx')], ['slides', pwsh('npm install pptxgenjs --save')], ['sheet', pwsh('pnpm add exceljs@4')],
  // 脚本：写进文件的，和再去跑它的
  ['word', write('.build\\build_doc.py', BUILD)], ['word', write('.build/build_doc.py', BUILD)], ['word', write('new.js', 'import { Document, Packer } from "docx"\nPacker.toBuffer(new Document({}))')], ['sheet', write('x.py', 'from openpyxl import Workbook\nwb = Workbook()\nwb.save("a.xlsx")')], ['slides', write('x.py', 'from pptx import Presentation\np = Presentation()\np.save("a.pptx")')],
  ['sheet', write('x.py', 'import pandas as pd\nwith pd.ExcelWriter("a.xlsx") as w:\n    pass')], ['word', write('x.py', 'import zipfile\nz = zipfile.ZipFile("a.docx", "w")\nz.writestr("[Content_Types].xml", "")')], ['pdf', write('x.py', 'from reportlab.pdfgen import canvas')], ['word', edit('plain.py', BUILD)], ['suite', write('x.py', 'import subprocess\nsubprocess.run(["soffice", "--headless", "a"])')], ['word', write('x.py', 'import os\nos.startfile(r"C:\\a.docx")')],
  ['word', write('x.py', 'from docx import Document\nd = Document("别处的模板.docx")\nd.save("a.docx")')],
  ['word', pwsh(`& "${PYTHON}" .build\\build_doc.py`)], ['word', pwsh(`${PYTHON} .build\\build_doc.py`)], ['word', pwsh('cd .build; python build_doc.py')], ['word', bash('cd .build && python build_doc.py')], ['word', pwsh('python "my tools\\make it.py"')], ['word', ['pwsh', { command: 'python build_doc.py', workdir: '.build' }]], ['word', pwsh('.\\open.ps1')], ['word', pwsh('powershell -ExecutionPolicy Bypass -File open.ps1')], ['word', pwsh('.\\open.bat')], ['word', pwsh('$env:X = "1"; python .build\\build_doc.py 2>&1 | Select-Object -Last 5')],
]

/** 在同一个文件夹里，一条都不该拦的。 */
const FINE: Step[] = [
  // 只是查、只是找
  pwsh('Get-Process -Name WINWORD,soffice -ErrorAction SilentlyContinue'), pwsh('Get-Process winword'), pwsh('Stop-Process -Name winword'), pwsh('Get-Command soffice, winword'), pwsh('where.exe winword'), bash('which soffice'), pwsh('Test-Path "C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE"'),
  pwsh('Get-ChildItem C:\\ -Recurse -Filter WINWORD.EXE -ErrorAction SilentlyContinue'), pwsh('$p = "C:\\Program Files\\LibreOffice\\program\\soffice.exe"; Test-Path $p'), pwsh('Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\\Word.Application\\CurVer"'), pwsh('[type]::GetTypeFromProgID("Word.Application")'), pwsh('Get-ChildItem *.docx | Select-Object Name'), pwsh('Copy-Item 合同.docx 备份.docx'), pwsh('tasklist | findstr -i excel'),
  // 搜代码、提交、说明里提到
  bash('rg "from docx import" src'), pwsh('Select-String -Pattern "New-Object -ComObject Word.Application" -Path *.ps1'), pwsh('git grep -n "import docx"'), pwsh('git commit -m "from docx import; winword 启动不了"'), pwsh("git commit -m @'\n支持 docx\n\nExcel 的导出\nnotepad 打开\n'@"), pwsh('Get-Content .build\\build_doc.py'), pwsh('Remove-Item .build\\build_doc.py'), pwsh('git add .build/build_doc.py'), pwsh('echo "start winword"'),
  write('说明.md', '```python\nfrom docx import Document\nDocument().save("a.docx")\n```\n先 pip install python-docx，再 New-Object -ComObject Word.Application'), write('a.html', '<p>winword</p>'), write('a.txt', BUILD), pwsh("Set-Content 说明.md @'\nExcel 怎么用\nwinword 是什么\nfrom docx import Document\n'@"),
  // 只读一份现成的
  pwsh('python read.py'), write('读合同.py', READ_ONLY), pwsh('python -c "import docx; print(docx.Document(\'合同.docx\').paragraphs[0].text)"'), write('读表.py', 'from openpyxl import load_workbook\nwb = load_workbook("数据.xlsx", data_only=True)\nprint(wb.active["A1"].value)'), pwsh('python -c "import pandas as pd; print(pd.read_excel(\'数据.xlsx\'))"'), write('读.js', 'const X = require("xlsx"); const b = X.readFile("a.xlsx"); require("fs").writeFileSync("a.json", JSON.stringify(b.Sheets))'), write('读.py', 'from pptx import Presentation\nfor s in Presentation("a.pptx").slides: print(s)'), bash('unzip -p 合同.docx word/document.xml'), pwsh('pandoc 合同.docx -t markdown -o 合同.md'),
  write('图.py', 'from docx import Document\nd = Document("合同.docx")\nimg.save("a.png")'),
  // 改他本来就有的那一份
  write('改表.py', 'from openpyxl import load_workbook\nwb = load_workbook("数据.xlsx")\nwb.active["A1"] = 1\nwb.save("数据.xlsx")'),
  // 平常的开发活
  pwsh('pnpm run build; pnpm run test'), pwsh('npm install'), pwsh('npm install react'), pwsh('python -m pytest -q'), pwsh('python plain.py'), pwsh('dotnet build'), bash('make && ./run.sh'), pwsh('python -m http.server 8765'), pwsh('Start-Process msedge http://localhost:3000'), pwsh('code a.ts'), pwsh('node scripts/export.js --format=excel'), bash('npm run export -- --format excel'), pwsh('cmd /c "npm run word"'), pwsh('write "hello"'), pwsh('$excel = 1; $x = "excel"'), bash('for wps in a; do echo $wps ${excel}; done'),
  pwsh('pip install -r requirements.txt'), pwsh('python -c "from PIL import Image; Image.new(\'RGB\',(1,1)).save(\'a.png\')"'), write('src/a.ts', 'import { word } from "./word"\nexport const excel = word'), pwsh('Start-Process python -ArgumentList "plain.py"'), pwsh('notepad++ a.txt'), pwsh('explorer.exe /select,合同.docx'),
  // 别的工具
  ['skill', { name: 'computer-use' }], ['skill', { name: 'dsh-doc' }], ['skill', { name: 'officehours' }], ['skill', {}], ['read', { file_path: '合同.docx' }], ['web_fetch', { url: 'https://example.com/a.docx' }], ['mcp__BrowserControl__browser_open', { url: 'https://learn.microsoft.com/office' }], ['grep', { pattern: 'winword' }], ['write', {}], ['pwsh', { command: 3 }],
]

/** 打开电脑上的浏览器（只在写文档的这一轮里拦，看下面“写文档时”那一项）。考题只认字，不会真的去跑。 */
const BROWSER_BLOCKED: Step[] = [
  pwsh('Start-Process msedge'), pwsh('Start-Process msedge https://example.com/editor'), pwsh('Start-Process -FilePath "C:\\没有这个文件夹\\msedge.exe" -ArgumentList "https://example.com"'), pwsh('& "C:\\没有这个文件夹\\chrome.exe" a.html'), pwsh('if ($false) { Start-Process msedge https://example.com/editor }'), pwsh('start chrome'), pwsh('chrome.exe https://example.com'), pwsh('firefox'),
  pwsh('Start-Process "https://example.com/editor"'), pwsh('start https://example.com'), pwsh('explorer.exe "https://example.com"'), pwsh('Start-Process microsoft-edge:https://example.com'), pwsh('[System.Diagnostics.Process]::Start("https://example.com")'), pwsh('cmd /c start https://example.com'), pwsh('cmd /c "start msedge https://example.com"'), pwsh('Start-Process .\\文章.html'), pwsh('Invoke-Item 文章.html'), pwsh('ii "D:\\资料 夹\\文章.html"'),
  pwsh('python -m webbrowser https://example.com'), pwsh('python -c "import webbrowser; webbrowser.open(\'https://example.com\')"'), bash('start msedge https://example.com'), bash('explorer.exe https://example.com'), bash('cd a && start https://example.com'),
]
const BROWSER_FINE: Step[] = [
  // 只是提到、只看、只找
  pwsh('Get-Process msedge'), pwsh('git log --grep=chrome'), pwsh('rg -n "Start-Process msedge" .'), pwsh('Get-Content 文章.html'), pwsh('echo "https://example.com"'), pwsh('Test-Path "C:\\没有这个文件夹\\chrome.exe"'), pwsh("Set-Content 说明.md @'\nstart https://example.com\nmsedge 是什么\n'@"), pwsh('$u = "https://example.com"'), pwsh('Stop-Process -Name chrome'),
  // 没有窗口的；取一张网页的字
  pwsh('msedge --headless --dump-dom https://example.com'), pwsh('Invoke-WebRequest https://example.com'), pwsh('curl https://example.com -o a.html'), bash('curl -s https://example.com'), pwsh('python fetch.py https://example.com'), pwsh('npm install firefox-profile'), pwsh('npx playwright test --browser=chromium'), pwsh('python -m http.server 8765'), pwsh('code a.html'), pwsh('explorer.exe /select,a.html'),
  // 别的工具：DSH 自带浏览器查资料不在这里管
  ['web_fetch', { url: 'https://example.com' }], ['mcp__BrowserControl__browser_open', { url: 'https://example.com' }], ['read', { file_path: 'a.html' }], ['pwsh', {}], ['pwsh', { command: 3 }],
]
describe('认：是不是在打开电脑上的浏览器', () => {
  it.each(BROWSER_BLOCKED.map(step => [show(step), step] as const))('是 %s', (_, [name, args]) => { expect(opensBrowser({ name, args, cwd: plain.copy })).toBe(true) })
  it.each(BROWSER_FINE.map(step => [show(step), step] as const))('不是 %s', (_, [name, args]) => { expect(opensBrowser({ name, args, cwd: plain.copy })).toBe(false) })
})

describe('认：是不是在开 Office、做这类文件', () => {
  it.each(BLOCKED.map(([kind, step]) => [show(step), kind, step] as const))('拦 %s', (_, kind, step) => { expect(use(plain, step)).toBe(kind) })
  it.each(FINE.map(step => [show(step), step] as const))('不拦 %s', (_, step) => { expect(use(plain, step)).toBeUndefined() })
  it('写代码的项目：给项目加这种功能的照常；只有清单里没有这个库、又直接去跑一个做文档的脚本，才拦', () => {
    const app = folders({ 'package.json': '{"dependencies":{"react":"19"}}', 'server/requirements.txt': 'flask\n', '老的/导出.py': BUILD, '老的/开.ps1': 'winword' }, { 'build_doc.py': BUILD, 'x.py': 'from openpyxl import Workbook\nWorkbook().save("a.xlsx")' })
    for (const step of [write('src/export.ts', 'import ExcelJS from "exceljs"\nawait new ExcelJS.Workbook().xlsx.writeBuffer()'), write('server/export.py', BUILD), pwsh('npm install exceljs docx'), pwsh('.venv\\Scripts\\python.exe -m pip install python-docx'), pwsh('npm run dev'), pwsh('python 老的\\导出.py'), pwsh('.\\老的\\开.ps1'), edit('老的/导出.py', BUILD)]) expect(use(app, step), show(step)).toBeUndefined()
    expect(use(app, pwsh('python build_doc.py'))).toBe('word'); expect(use(app, pwsh('python x.py'))).toBe('sheet'); expect(use(app, pwsh('winword'))).toBe('word'); expect(use(app, ['skill', { name: 'office' }])).toBe('suite')
    // 副本里的清单写上了这个库：它就是在给项目加功能
    writeFileSync(join(app.copy, 'server', 'requirements.txt'), 'flask\npython-docx==1.1\n')
    expect(use(app, pwsh('python build_doc.py'))).toBeUndefined(); expect(use(app, pwsh('python x.py'))).toBe('sheet')
  })
  it('不是写代码的项目，分支自己在副本里建一个清单也没用；他的项目里本来就有的脚本，改它、跑它照常', () => {
    const mine = folders({ '工具/导出.py': BUILD }, { 'requirements.txt': 'python-docx', 'b.py': BUILD })
    expect(use(mine, pwsh('python b.py'))).toBe('word'); expect(use(mine, pwsh('pip install python-docx'))).toBe('word')
    expect(use(mine, pwsh('python 工具\\导出.py'))).toBeUndefined(); expect(use(mine, edit('工具/导出.py', BUILD))).toBeUndefined()
  })
  it('再怪、再长的命令和内容也不出错、不卡住', () => {
    const at = Date.now()
    for (const text of ['"'.repeat(3000), '$x = "'.repeat(3000), '('.repeat(20_000), 'a\\'.repeat(20_000), 'start '.repeat(5000), ' '.repeat(50_000), '<<A\n'.repeat(3000), 'x=“”'.repeat(5000), 'pip install '.repeat(4000), "@'\n".repeat(4000), 'python '.repeat(6000), '[Content_Types].xml '.repeat(4000), 'winwor'.repeat(20_000), 'pandoc '.repeat(4000)]) for (const step of [pwsh(text), bash(text), write('a.py', text), write('a.ps1', text)]) expect(() => use(plain, step)).not.toThrow()
    expect(Date.now() - at).toBeLessThan(15_000)
  })
})

describe('点名：只认名字出没出现', () => {
  const named = (...said: string[]) => said.map(s => namedIn(clausesOf(s))), can = (kind: Kind, ...said: string[]) => released(kind, named(...said))
  it.each(['给我一份 Word', '给我一份word文档', '要ＷＯＲＤ版的', '导出成 docx', '看下 D:\\资料\\合同.docx', '用 WPS 打开看看', '做个 PPT', '做一份幻灯片', '存成 PDF', '/office', '用 LibreOffice 转一下', '做成 .doc 的', '给我一份“Word”', '给我一份「docx 文件」', '要不要用 Word 你自己看，能不能给我一份 Word',
    '不要太长的 Word', '写一份 Word，不要太花哨', '怎么不给我 Word', '为什么不用 Word 做', '特别是 Word 那份', '不要 PDF 要 Word', '不要 PDF，给我 Word', '给我 docx，别用 Word 打开', '不要忘了给我 Word', 'Word 打不开', '你给我的不能用 Word 打开'])('算：%s', (said) => { expect(can('word', said)).toBe(true) })
  it.each(['写一篇 2000 字的文章，整理成一份文档', '做个表格', '不要用 Word', '不要用Word、WPS或者记事本', '别给我整成 Word', '别他妈用 Word 了', '谁他妈让你用 Word 的', '谁让你做成docx的？', '没让你用 Word', '禁止启动 Word，WPS，记事本。', '不许打开 Word', 'Word 就不用了', 'Word 不要了啊！！！！！！！！！！！！！！！！！！！！', 'Word 和 PDF 都不要', '不需要 docx', '不要 .docx', '你他妈怎么又用 Word', '怎么又是 Word', '改一下 password', '加上 word-wrap: break-word', '在 WordPress 上发', '用记事本打开',
    '> 给我一份 Word\n照这个意思写', '```\n给我一份 Word\n```\n照这个写', '客户说“给我一份 Word 吧”，你写一篇回复', '', '接着写'])('不算：%s', (said) => { expect(can('word', said)).toBe(false) })
  it('很长的一串也不卡住', () => {
    const at = Date.now()
    for (const bit of ['做成', '他妈', '的', '.', '！', 'word', 'word、', ' ', '不要', '怎么又', '不']) for (const text of [`不要${bit.repeat(3000)}x word`, `word 不要${bit.repeat(3000)}x`, `word${bit.repeat(3000)}x`, `“${bit.repeat(3000)}”`]) expect(() => can('word', text)).not.toThrow()
    expect(Date.now() - at).toBeLessThan(5000)
  })
  it('从头到尾都算，不只看最后一句；最后一次提到时说了不要的，那一样又拦上；点了别的名，不要的那一样还是不要', () => {
    expect(can('word', '给我一份 Word', '再加 500 字')).toBe(true); expect(can('suite', '给我一份 Excel')).toBe(true); expect(can('word', '存成 PDF')).toBe(true)
    expect(can('word', '给我一份 Word', '不要用 Word 了')).toBe(false); expect(can('word', '不要用 Word', '算了，还是给我 Word')).toBe(true)
    expect(can('word', '不要 Word，给我 PDF')).toBe(false); expect(can('pdf', '不要 Word，给我 PDF')).toBe(true)
    expect(can('note', '用记事本打开')).toBe(true); expect(can('suite', '用记事本打开')).toBe(false); expect(can('word')).toBe(false)
  })
})

describe('接在 DSH 上', () => {
  const agent = (id: string, header: Record<string, unknown>, events: unknown[] = []): any => ({ id, ctx: {}, status: 'running', session: { id, header, snapshotEvents: () => events } })
  async function plugin(files: Record<string, string> = {}) {
    const { copy, live } = folders(files), h = fakeHost(copy), on: Record<string, (...a: any[]) => any> = {}, stops: Array<() => unknown> = [], here: unknown[] = [], lead: unknown[] = []
    const branch = agent('s1', { cwd: copy, origin: 'subagent', parentSession: 'coord', agentPreset: 'thread-worker' }, here), kid = agent('k', { cwd: copy, origin: 'subagent', parentSession: 's1', delegationDepth: 2, agentPreset: 'thread-kid' }), agents: Record<string, any> = { coord: agent('coord', { cwd: copy }, lead), s1: branch, k: kid }
    let service!: ThreadsService
    await apply({
      ...h.ctx, on: (name: string, fn: (...a: any[]) => unknown) => { on[name] = fn; return () => undefined }, effect: (fn: () => () => unknown) => { stops.push(fn()) }, inject: () => undefined,
      provide: (name: string, value: unknown) => { if (name === 'tercet') service = value as ThreadsService; return () => undefined },
      get: (name: string) => name === 'agentPresets' ? { presetForSession: (s: any) => s.header.agentPreset ?? null } : name === 'workingDirectory' ? { get: () => copy } : undefined,
      agents: { get: (id: string) => agents[id], list: () => Object.values(agents) },
      storageDomain: { open: async (spec: { name: string }) => { const meta = new MemoryTable<any>(); return { table: (n: string) => spec.name !== 'tercet_dsh' ? meta : n === 'projects' ? h.projects : h.threads, close: async () => undefined } } },
    } as any, { isolation: true })
    await h.projects.put('p', { id: 'p', name: 'n', liveFolder: live, workRepo: join(copy, '..', 'nowhere'), coordinatorSessionId: 'coord', maxRunning: 3 } as any)
    await h.threads.put('t', { id: 't', projectId: 'p', name: 'branch-1', title: '文章', sessionId: 's1', status: 'working', goal: '中控写的：做一份 Word', worktreePath: copy, writeScopes: [], updatedAt: 'x', createdAt: 'x', usedTokens: 0 } as any)
    let n = 0
    const event = (text: string, source: Record<string, unknown>) => ({ type: 'user/message', time: Date.parse('2026-12-26T10:00:00Z') + ++n * 1000, data: { id: 'm' + n, source, content: [{ type: 'text', text }] } })
    const tools = (who: any) => async ([name, args]: Step): Promise<any> => on['tools/pre-execute']({ name, arguments: args, agent: who }, async () => ({ kind: 'allow' }))
    return {
      service, h, here, agents, copy, live, use: tools(branch), kid: tools(kid), chat: tools(agent('chat', { cwd: copy })), patch: (more: Record<string, unknown>) => h.threads.update('t', t => ({ ...t, ...more })),
      says: (text: string, source: Record<string, unknown> = {}) => { const e = event(text, { kind: 'user', rpcId: 'r' + (n + 1), ...source }); here.push(e); return e },
      /** 他在中控说一句，中控摘一段转给这个分支。 */
      relays: async (text: string, quote: string) => { const e = event(text, { kind: 'user', rpcId: 'r' + (n + 1) }); lead.push(e); await h.threads.update('t', t => ({ ...t, orders: [...(t as any).orders ?? [], { quote, messageId: e.data.id, at: new Date(e.time + 500).toISOString() }] }) as any); return e },
      close: async () => { for (const stop of stops) await stop?.(); log.reset() },
    }
  }
  const OK = { kind: 'allow' }, NO = { kind: 'deny', reason: USE_DOC }
  /** 用户那次的几步，照原来的先后。 */
  const THAT_TIME: Array<[Step, 'no' | 'ok' | 'other']> = [
    [['skill', { name: 'office' }], 'no'], [pwsh(`@'\nfrom docx import Document\nprint(Document)\n'@ | & "${PYTHON}" -`), 'no'], [write('.build\\build_doc.py', BUILD), 'no'], [pwsh(`& "${PYTHON}" .build\\build_doc.py`), 'no'],
    [pwsh('$word = New-Object -ComObject Word.Application\n$word.Visible = $false'), 'no'], [pwsh('Get-Process -Name WINWORD,soffice'), 'ok'], [['skill', { name: 'computer-use' }], 'ok'], [['cua_run_code', { code: 'await cua.apps.list()' }], 'other'],
    [pwsh(`Start-Process -FilePath "${PYTHON}" -ArgumentList '-m','http.server','8765' -WindowStyle Hidden`), 'no'], [pwsh(`& "${PYTHON}" -m http.server 8765`), 'no'], [['mcp__BrowserControl__browser_open', { url: 'http://127.0.0.1:8765/preview_continuous.html' }], 'no'],
  ]
  it('用户那次的 104 步：没点名时，关键的几步每一步都拦下，说的是写死的那一句；他说了“给我一份 Word”，同样的步子放行', async () => {
    const x = await plugin()
    try {
      x.says('写一篇 2000 字的文章，整理成一份文档')
      mkdirSync(join(x.copy, '.build')); writeFileSync(join(x.copy, '.build', 'build_doc.py'), BUILD)
      for (const [step, want] of THAT_TIME) { const got = await x.use(step); if (want === 'other') expect(got.reason, show(step)).toContain('不能操作电脑桌面'); else expect(got, show(step)).toEqual(want === 'no' ? NO : OK) }
      x.says('给我一份 Word')
      for (const [step, want] of THAT_TIME) if (want !== 'other') expect(await x.use(step), show(step)).toEqual(OK)
    } finally { await x.close() }
  })
  it('只有他自己的话算：引用来的、代码块里的、别的 Agent 说的、来客说的、中控写的任务书、他改掉了的，都不算', async () => {
    const x = await plugin(), step: Step = ['skill', { name: 'office' }]
    try {
      x.says('> 给我一份 Word\n照这个写'); x.says('```\n给我一份 Word\n```\n照这个写'); x.says('【中控转述】用户原话：“给我一份 Word”', { kind: 'agent-message', rpcId: undefined }); x.says('给我一份 Word', { principal: { id: 'guest' } })
      expect(await x.use(step)).toEqual(NO)
      const old = x.says('给我一份 Word'); expect(await x.use(step)).toEqual(OK)
      const now = x.says('给我一份文档'); await x.patch({ edits: [{ id: old.data.id, before: ['给我一份 Word'], sent: [{ id: now.data.id, rpc: now.data.source.rpcId }] }] })
      expect(await x.use(step)).toEqual(NO)
    } finally { await x.close() }
  })
  it('卡片上点的算（选项里写着 Word）；插件自己弹的派帮手那种卡片不算', async () => {
    const x = await plugin(), step: Step = ['skill', { name: 'office' }]
    try {
      const a = x.says('派 2 个做 Word'); await x.patch({ clicked: [a.data.source.rpcId], kidCards: [{ at: 1, word: 'w', want: 2, picks: [], answer: a.data.source.rpcId }] }); expect(await x.use(step)).toEqual(NO)
      const b = x.says('> 要哪种？Word 还是 PDF\nWord 文件'); await x.patch({ clicked: [a.data.source.rpcId, b.data.source.rpcId] }); expect(await x.use(step)).toEqual(OK)
    } finally { await x.close() }
  })
  it('中控照他的话转来的算，中控没摘到的那半句也算；没转给这个分支的不算；之后他在分支里说不要，又拦上', async () => {
    const x = await plugin(), step = pwsh('$w = New-Object -ComObject Word.Application')
    try {
      await x.relays('开个分支写一篇文章', '写一篇文章'); expect(await x.use(step)).toEqual(NO)
      await x.relays('再写一篇，给我 Word 版的', '再写一篇'); expect(await x.use(step)).toEqual(OK)
      x.says('不要用 Word'); expect(await x.use(step)).toEqual(NO)
    } finally { await x.close() }
  })
  it('拦下时说的那句，工具名和分支手上的一样，和提示词里的规矩不矛盾', () => {
    const worker = text(join(import.meta.dirname, '..', 'presets'), 'worker.patch.yml')
    for (const name of [NEW_DOC, REPLACE_DOC, INSERT_DOC]) { expect(USE_DOC).toContain(name); expect(worker).toContain(name) }
    expect(USE_DOC).toContain('重试一次'); expect(USE_DOC).not.toMatch(/thread_show|放成卡片/)
  })
  it('帮手同样拦，看的是派它的那个分支里他说的话；说给它的话里没有它用不了的工具；普通对话不管', async () => {
    const x = await plugin(), step = pwsh('winword')
    try {
      x.says('写一篇文章'); const got = await x.kid(step)
      expect(got).toMatchObject({ kind: 'deny', reason: expect.stringContaining('交给派你的分支') }); expect(got.reason).toContain('不要启动 Office'); expect(got.reason).not.toContain('thread_')
      expect(await x.kid(write('b.py', BUILD))).toMatchObject({ kind: 'deny' }); expect(await x.kid(['skill', { name: 'office' }])).toMatchObject({ kind: 'deny' }); expect(await x.chat(step)).toEqual(OK)
      x.says('给我一份 Word'); expect(await x.kid(step)).toEqual(OK)
    } finally { await x.close() }
  })
  it('本地网页只在写文档时拦：没写文档的不拦；他说的是做网页的不拦；他又说了别的，重新算；写代码的项目不拦', async () => {
    const page: Step = ['mcp__BrowserControl__browser_open', { url: 'http://localhost:8765/a.html' }], file: Step = ['mcp__bu-browser__browser_open', { url: 'file:///C:/a.html' }], web: Step = ['mcp__BrowserControl__browser_open', { url: 'https://example.com' }], doc: Step = ['thread_doc_new', { title: 'a', markdown: 'b' }]
    const x = await plugin()
    try {
      x.says('写一篇文章'); for (const s of [page, file, web]) expect(await x.use(s), show(s)).toEqual(OK)
      expect(await x.use(doc)).toEqual(OK); for (const s of [page, file, pwsh('npx serve .')]) expect(await x.use(s), show(s)).toEqual(NO)
      expect(await x.use(web)).toEqual(OK); expect(await x.use(['web_fetch', { url: 'https://example.com' }])).toEqual(OK)
      x.says('接着'); expect(await x.use(page)).toEqual(OK)
      for (const name of ['thread_doc_replace', 'thread_doc_insert']) { x.says('再改一处'); expect(await x.use([name, { doc: 'a' }])).toEqual(OK); expect(await x.use(page), name).toEqual(NO) } // 改同一份也算在写文档；只是读不算
      x.says('看一眼'); expect(await x.use(['thread_doc_read', { doc: 'a' }])).toEqual(OK); expect(await x.use(page)).toEqual(OK)
      x.says('不要开浏览器'); expect(await x.use(doc)).toEqual(OK); expect(await x.use(page)).toEqual(NO)
      x.says('用浏览器打开给我看'); expect(await x.use(doc)).toEqual(OK); expect(await x.use(page)).toEqual(OK); expect(await x.use(['skill', { name: 'office' }])).toEqual(NO)
      x.says('不用浏览器了，做成网页给我看'); expect(await x.use(doc)).toEqual(OK); expect(await x.use(page)).toEqual(OK)
    } finally { await x.close() }
    const app = await plugin({ 'package.json': '{}' })
    try { app.says('写一篇文章'); expect(await app.use(['skill', { name: 'office' }])).toEqual(NO); expect(await app.use(page)).toEqual(OK) } finally { await app.close() }
  })
  it('打开电脑上的浏览器，写文档的这一轮里拦：没在写的、写代码的项目不拦；他点了浏览器、网页、Chrome、Edge 的名就放行，说了不要的照拦', async () => {
    const open = pwsh('if ($false) { Start-Process msedge https://example.com/editor }'), doc: Step = ['thread_doc_new', { title: 'a', markdown: 'b' }], x = await plugin()
    try {
      x.says('写一篇文章'); expect(await x.use(open)).toEqual(OK); expect(await x.use(doc)).toEqual(OK); expect(await x.use(open)).toEqual(NO); expect(await x.use(['web_fetch', { url: 'https://example.com' }])).toEqual(OK); expect(await x.kid(open)).toMatchObject({ kind: 'deny' })
      x.says('再看看'); expect(await x.use(open)).toEqual(OK)
      for (const said of ['给我一份 Word', '不要打开浏览器', '别用 Chrome']) { x.says(said); expect(await x.use(doc)).toEqual(OK); expect(await x.use(open), said).toEqual(NO) }
      for (const said of ['用 Edge 打开给我看', '在浏览器里打开', '写完用 chrome 打开', '做成网页']) { const y = await plugin(); try { y.says(said); expect(await y.use(doc)).toEqual(OK); expect(await y.use(open), said).toEqual(OK); expect(await y.use(pwsh('winword')), said).toEqual(NO); y.says('别开浏览器了'); expect(await y.use(doc)).toEqual(OK); expect(await y.use(open), said).toEqual(NO) } finally { await y.close() } }
    } finally { await x.close() }
    const app = await plugin({ 'package.json': '{}' })
    try { app.says('写一篇文章'); expect(await app.use(doc)).toEqual(OK); expect(await app.use(open)).toEqual(OK) } finally { await app.close() }
  })
  describe('已经有文档了，不许换成网页来代替', () => {
    const PAGE = '<!doctype html><html><body><h1>文章</h1></body></html>', KEEP = { kind: 'deny', reason: KEEP_DOC }
    const doc = (at = '2026-12-26T09:00:00.000Z', id = 'aaaaaaaa-1') => ({ id, kind: 'text', title: '文章', at }), page = (path: string, at: string) => ({ id: 'p1', kind: 'file', title: '网页', path, at })
    const make: Step[] = [write('文章.html', PAGE), write('out\\a.HTM', PAGE), ['thread_show', { title: '图文版', path: '文章.html' }], ['thread_show', { title: '图文版', path: ' ./out/文章.htm ' }], edit('文章.html', '<h1>大</h1>'),
      pwsh(`Set-Content 文章.html @'\n${PAGE}\n'@`), bash(`cat > a.html <<'EOF'\n${PAGE}\nEOF`)]
    it('他说加图表、加字、写得更好看：做网页、交网页、起本地网页，每一步都退回，说的是同一句；换成改原文档就放行', async () => {
      for (const said of ['随便加一点表格、饼图、柱状图', '再加 500 字，写得更好看一点', '不要做成网页，加张图', '谁让你做成 HTML 的，改回来', '> 做成网页\n照这个意思加点图', '```html\n<html></html>\n```\n这段代码不管，加点图', '客户说“做成网页吧”，你先加点图']) {
        const x = await plugin()
        try {
          await x.patch({ shown: [doc()] }); x.says('写一篇文章'); x.says(said)
          for (const step of make) expect(await x.use(step), said + ' / ' + show(step)).toEqual(KEEP)
          for (const step of [pwsh('python -m http.server 8765'), ['mcp__BrowserControl__browser_open', { url: 'http://127.0.0.1:8765/a.html' }]] as Step[]) expect(await x.use(step), show(step)).toEqual(KEEP)
          for (const step of [['thread_doc_read', {}], ['thread_doc_insert', { after: '文末', markdown: '字' }], ['thread_doc_replace', { find: 'a', replace: 'b' }]] as Step[]) expect(await x.use(step), show(step)).toEqual(OK)
          expect((await x.kid(write('b.html', PAGE))).reason).toMatch(/请在原文档里修改。(?!.*thread_).*交给派你的分支/)
        } finally { await x.close() }
      }
    })
    it('中控的任务书里写着网页不算，中控照他的话转来的算', async () => {
      const x = await plugin()
      try {
        await x.patch({ shown: [doc()], goal: '做成网页版' }); await x.relays('给文章加点图', '给文章加点图'); expect(await x.use(make[0]!)).toEqual(KEEP)
        await x.relays('另外做一份网页版', '另外做一份'); for (const step of make) expect(await x.use(step), show(step)).toEqual(OK)
      } finally { await x.close() }
    })
    it('他点了名就放行：在这里说的、在卡片上点的都算', async () => {
      for (const said of ['另外做一份网页版', '给我个 html', '做个小程序', '做成网站', '不要 Word，要网页', '把它放到官网上']) {
        const x = await plugin(); try { await x.patch({ shown: [doc()] }); x.says(said); for (const step of make) expect(await x.use(step), said).toEqual(OK) } finally { await x.close() }
      }
      const x = await plugin(); try { await x.patch({ shown: [doc()] }); x.says('做个计算器'); expect(await x.use(make[0]!)).toEqual(KEEP); const e = x.says('做成网页'); await x.patch({ clicked: [e.data.source.rpcId] }); expect(await x.use(make[0]!)).toEqual(OK) } finally { await x.close() }
    })
    it('不误拦：没有文档的、本来就是做网页的、写代码的项目、他项目里本来就有的网页、读网页、把网页里的内容抄进文档、别的文件', async () => {
      const none = await plugin(); try { none.says('做个计算器'); for (const step of make) expect(await none.use(step), show(step)).toEqual(OK) } finally { await none.close() }
      const first = await plugin(); try { await first.patch({ shown: [page('C:\\w\\a.html', '2026-12-26T08:00:00.000Z'), doc()] }); first.says('按钮大一点'); for (const step of make) expect(await first.use(step), show(step)).toEqual(OK) } finally { await first.close() }
      const later = await plugin(); try { await later.patch({ shown: [doc(), page('C:\\w\\a.html', '2026-12-26T10:00:00.000Z')] }); later.says('再加 500 字'); expect(await later.use(make[2]!)).toEqual(KEEP) } finally { await later.close() } // 上次换坏了的那一张，不能当成本来就是做网页的
      const app = await plugin({ 'package.json': '{}' }); try { await app.patch({ shown: [doc()] }); app.says('按钮大一点'); for (const step of make) expect(await app.use(step), show(step)).toEqual(OK) } finally { await app.close() }
      const x = await plugin({ '旧/首页.html': PAGE })
      try {
        await x.patch({ shown: [doc()] }); x.says('把那个文件里的内容抄进来，再给我看看原来的')
        for (const step of [['thread_show', { title: '首页', path: '旧/首页.html' }], ['thread_show', { title: '首页', path: join(x.live, '旧', '首页.html') }], edit('旧/首页.html', '<h1>'), ['read', { file_path: '旧/首页.html' }], pwsh('Get-Content 旧/首页.html'), bash('rg "<html" 旧/首页.html'), pwsh('Invoke-WebRequest https://example.com -OutFile a.html'), bash('curl -s https://example.com > a.html'),
          ['web_fetch', { url: 'https://example.com/a.html' }], ['mcp__BrowserControl__browser_open', { url: 'https://example.com/a.html' }], ['thread_doc_insert', { after: '文末', markdown: '```html\n' + PAGE + '\n```' }], ['thread_show', { title: '图', path: 'a.png' }], ['thread_show', { title: '表', path: '数据.csv' }], write('说明.md', PAGE), write('a.htmlx', 'x'), ['thread_draft', { title: 'a', body: PAGE }]] as Step[]) expect(await x.use(step), show(step)).toEqual(OK)
        x.says('这段 HTML 是什么意思：\n```html\n' + PAGE + '\n```'); expect(await x.use(['read', { file_path: 'a.html' }])).toEqual(OK)
      } finally { await x.close() }
    })
    it('要另写一份、要整篇改，只看他最近那一句里有没有这几个字；说不要的不算', () => {
      const at = (s: string, what: 'copy' | 'whole') => rewrites(clausesOf(s), what)
      for (const s of ['另外做一份给老板看的', '另写一份', '再写一份短的', '复制一份再改', '翻译成英文', '新建一份文档']) expect([s, at(s, 'copy'), at(s, 'whole')]).toEqual([s, true, true])
      for (const s of ['整篇改成口语', '全文精简一半', '重写一遍']) expect([s, at(s, 'copy'), at(s, 'whole')]).toEqual([s, false, true])
      for (const s of ['加点表格、饼图', '再加 500 字，写得更好看一点', '把第二段改成表格', '不要新建', '不要重写', '另外，标题改一下', '']) expect([s, at(s, 'copy'), at(s, 'whole')]).toEqual([s, false, false])
    })
  })
  it('拦下记一次日志，没有他的话、没有写了什么；这一块出错、读不到分支的对话时不拦', async () => {
    const x = await plugin(), lines: string[] = [], info = log.info.bind(log)
    log.info = (...a) => { lines.push(JSON.stringify(a)) }
    try {
      x.says('写一篇关于咖啡的文章'); await x.use(write('b.py', BUILD + '# 咖啡')); const mine = lines.filter(l => l.includes('拦下'))
      expect(mine).toHaveLength(1); expect(mine[0]).toContain('branch-1'); expect(mine[0]).not.toContain('咖啡')
      delete x.agents.s1; expect(await x.kid(pwsh('winword'))).toEqual(OK)
      x.here.push({ type: 'user/message', get data() { throw new Error('坏了') } }); expect(await x.use(pwsh('winword'))).toEqual(OK)
    } finally { log.info = info; await x.close() }
  })
})
