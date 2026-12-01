/**
 * Generic A-share security-code classification shared by the market pipeline
 * (ashare) and the account rules (portfolio). No instrument identity guessing:
 * only the exchange/board prefix encoded in the code itself.
 */

/** 从 6 位代码推断板块。仅用于权限判断，不用于行情查询。 */
export function inferBoard(code: string): string | undefined {
  const digits = code.split('.')[0].replace(/[^0-9]/g, '');
  if (digits.length !== 6) return undefined;
  // 北交所新代码段 920xxx 以及所有 .BJ 后缀一律归入 920，避免 920xxx.BJ 落到 main 绕过受限板块。
  if (/\.BJ$/i.test(code) || digits.startsWith('920')) return '920';
  if (digits.startsWith('688') || digits.startsWith('689')) return '688';
  if (digits.startsWith('300') || digits.startsWith('301')) return '300';
  if (digits.startsWith('8')) return '8';
  if (digits.startsWith('4')) return '4';
  return 'main';
}
