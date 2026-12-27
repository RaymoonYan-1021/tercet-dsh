/**
 * 文档标题用什么字体：一串候选，电脑上有哪个用哪个，一种都不卡死。插件里不带、不装、不从网上取任何字体。
 *  - 前面是思源宋体这一类（同一套字，几个名字），再是相近的：Mac 的宋体、装了 Office 才有的华文宋体、华文中宋（中宋粗得多，排后面）；
 *  - 最后一定要有宋体：微软的清单里，Windows 10、11 不分语言都自带（learn.microsoft.com/typography/fonts/windows_10_font_list、windows_11_font_list），前面的都不保证有。
 * 分两串：
 *  - TITLE_FONTS 交给 Word 和转 PDF 的部件：它们整段只挑一种，里面不能有纯英文的字体，不然中文也指过去；
 *  - PAGE_FONTS 给页面（client.js 的 PAPER_FONT，照抄的一份，有考题）和导出的 HTML：浏览器一个字一个字地找，所以宋体前面多一样 LATIN_FACE。
 */
export const TITLE_FONTS = ['Noto Serif SC', 'Source Han Serif SC', '思源宋体', 'Source Han Serif CN', 'Noto Serif CJK SC', 'Songti SC', 'STSong', '华文宋体', 'STZhongsong', '华文中宋', 'SimSun', '宋体'] as const
/** 每台 Windows 都有的那一种。Word 里一个字体只能写一个备选，写的就是它。 */
export const SURE_FONT = 'SimSun'
/**
 * 宋体自带的英文、数字是等宽的，又疏又丑：落到宋体的电脑上，英文和数字用系统自带的 Times New Roman。前面几种自己带着英文，轮不到它。
 * 只指着电脑上已有的字体（local），不下载。要限定管哪些字：Times New Roman 里也有“”、——、……、·，直接写进候选，中文的引号会变成窄的。
 */
export const LATIN_FACE = '@font-face { font-family: "tercet-dsh-latin"; src: local("Times New Roman"), local("Times"); unicode-range: U+20-7E, U+C0-24F; }'
export const PAGE_FONTS: readonly string[] = [...TITLE_FONTS.slice(0, TITLE_FONTS.indexOf(SURE_FONT)), 'tercet-dsh-latin', ...TITLE_FONTS.slice(TITLE_FONTS.indexOf(SURE_FONT)), 'serif']
