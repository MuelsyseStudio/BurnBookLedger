import zlib from 'node:zlib';

// ---------- Text Decoding (UTF-8 with automatic GB18030 fallback for Alipay CSV) ----------

export function decodeTextBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  // Strip UTF-8 BOM if present
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  // UTF-16 LE/BE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

// ---------- Zero-dependency XLSX (OOXML ZIP) Reader ----------

function readZipEntries(buf) {
  // Locate End of Central Directory (EOCD: 0x06054b50)
  let eocdOffset = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('不是有效的 .xlsx 压缩包结构');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const fileName = buf.toString('utf8', ptr + 46, ptr + 46 + fileNameLen);
    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compressedSize);

    entries.set(fileName.toLowerCase(), {
      name: fileName,
      compressionMethod,
      slice
    });
  }

  return entries;
}

function inflateZipEntry(entry) {
  if (!entry) return '';
  if (entry.compressionMethod === 0) {
    return entry.slice.toString('utf8');
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(entry.slice).toString('utf8');
  }
  throw new Error(`不支持的 ZIP 压缩方式: ${entry.compressionMethod}`);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(parseInt(num, 10)))
    .replace(/&amp;/g, '&');
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Z]/gi, '').toUpperCase();
  if (!letters) return -1;
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function excelSerialToIsoDate(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 20000 || num > 80000) return '';
  // Excel epoch: 1899-12-30 UTC
  const ms = Date.UTC(1899, 11, 30) + Math.round(num * 86400 * 1000);
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseXlsxRows(buf) {
  const entries = readZipEntries(buf);

  // 1. Parse sharedStrings.xml (if present)
  const sharedStrings = [];
  const ssEntry = entries.get('xl/sharedstrings.xml');
  if (ssEntry) {
    const ssXml = inflateZipEntry(ssEntry);
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
    let m;
    while ((m = siRegex.exec(ssXml)) !== null) {
      const inner = m[1];
      const parts = [];
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
      let tm;
      while ((tm = tRegex.exec(inner)) !== null) {
        parts.push(decodeXmlEntities(tm[1]));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  // 2. Locate first worksheet XML
  let sheetEntry = entries.get('xl/worksheets/sheet1.xml');
  if (!sheetEntry) {
    for (const [k, v] of entries.entries()) {
      if (k.startsWith('xl/worksheets/sheet') && k.endsWith('.xml')) {
        sheetEntry = v;
        break;
      }
    }
  }
  if (!sheetEntry) {
    throw new Error('未在 .xlsx 文件中找到工作表数据');
  }

  const sheetXml = inflateZipEntry(sheetEntry);
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rm;
  while ((rm = rowRegex.exec(sheetXml)) !== null) {
    const rowInner = rm[1];
    const rowCells = [];
    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cm;
    while ((cm = cellRegex.exec(rowInner)) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const refMatch = attrs.match(/\br="([^"]+)"/i);
      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const cellType = typeMatch ? typeMatch[1] : '';
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;

      let value = '';
      if (cellType === 'inlineStr') {
        const parts = [];
        const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tm;
        while ((tm = tRegex.exec(body)) !== null) {
          parts.push(decodeXmlEntities(tm[1]));
        }
        value = parts.join('');
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const idx = parseInt(rawVal, 10);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else {
          value = rawVal;
        }
      }

      if (colIdx >= 0) {
        while (rowCells.length < colIdx) rowCells.push('');
        rowCells[colIdx] = String(value).trim();
      } else {
        rowCells.push(String(value).trim());
      }
    }
    if (rowCells.some(c => c !== '')) {
      rows.push(rowCells);
    }
  }

  return rows;
}

// ---------- RFC-4180 CSV / TSV Parser ----------

export function parseDelimitedRows(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r') {
        if (text[i + 1] === '\n') i++;
        row.push(cell.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        cell = '';
      } else if (ch === '\n') {
        row.push(cell.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  row.push(cell.trim());
  if (row.some(c => c !== '')) rows.push(row);
  return rows;
}

// ---------- Structured Bill Aggregation (WeChat / Alipay / Bank Tables) ----------

const CATEGORY_META = {
  dining: '餐饮美食',
  shopping: '服饰网购',
  transport: '交通出行',
  living: '生活日用',
  entertainment: '文娱充值',
  medical: '医疗健康',
  other: '其他消费'
};

const KNOWN_SUB_MERCHANTS = [
  { keyword: 'Apple', patterns: [/apple/i, /苹果/, /itunes/i, /icloud/i, /app\s*store/i] },
  { keyword: '鹰角网络', patterns: [/鹰角/, /明日方舟/, /hypergryph/i, /终末地/] },
  { keyword: '米哈游', patterns: [/米哈游/, /原神/, /星穹铁道/, /绝区零/, /mihoyo/i] },
  { keyword: '库洛游戏', patterns: [/库洛/, /鸣潮/, /战双/, /kuro/i] },
  { keyword: '哔哩哔哩', patterns: [/哔哩哔哩/, /bilibili/i, /b站/, /大会员/] },
  { keyword: '腾讯充值', patterns: [/腾讯/, /qq音乐/, /绿钻/, /腾讯视频/, /腾讯会议/, /天美/, /王者荣耀/] },
  { keyword: '网易云音乐', patterns: [/网易云/, /网易游戏/, /黑胶/] },
  { keyword: '百度网盘', patterns: [/百度网盘/, /度盘/, /百度svip/i] },
  { keyword: 'Keep', patterns: [/\bkeep\b/i, /卡路里科技/] },
  { keyword: 'OpenAI', patterns: [/openai/i, /chatgpt/i] },
  { keyword: 'Google', patterns: [/google/i, /谷歌/, /youtube/i] },
  { keyword: 'Anthropic', patterns: [/anthropic/i, /claude/i] },
  { keyword: 'Cursor', patterns: [/cursor/i] },
  { keyword: 'xAI/Grok', patterns: [/\bgrok\b/i, /\bxai\b/i, /x\s*corp/i] },
  { keyword: 'Steam', patterns: [/\bsteam\b/i, /valve/i] },
  { keyword: 'WPS', patterns: [/\bwps\b/i, /金山办公/] },
  { keyword: '爱奇艺/优酷', patterns: [/爱奇艺/, /优酷/, /芒果tv/i] },
  { keyword: '夸克/阿里', patterns: [/夸克/, /88vip/i, /阿里云盘/] },
  { keyword: '京东PLUS', patterns: [/京东plus/i] },
  { keyword: 'Spotify/Netflix', patterns: [/spotify/i, /netflix/i] }
];

function classifyExpense(rawCat, counterparty, product, txType) {
  const combined = `${rawCat} ${counterparty} ${product} ${txType}`.toLowerCase();

  // 1. Explicit Alipay / standard category mapping
  if (/餐饮|美食|外卖|咖啡|奶茶|饮品|早餐|午餐|晚餐|食堂|麦当劳|肯德基|星巴克|瑞幸|霸王茶姬|喜茶|蜜雪|美团外卖|饿了么|海底捞|烧烤|火锅|面包|烘焙|汉堡/.test(combined)) {
    return 'dining';
  }
  if (/医疗|健康|医院|药房|药店|诊所|体检|挂号|牙科|眼科|医保|大药房|叮当快药/.test(combined)) {
    return 'medical';
  }
  if (/交通|出行|地铁|公交|滴滴|打车|高德打车|曹操|享道|t3出行|火车|铁路|12306|航空|机票|加油|停车|高速|etc|共享单车|哈啰|青桔|顺风车/.test(combined)) {
    return 'transport';
  }
  if (/文娱|娱乐|游戏|充值|会员|大会员|视频|音乐|电影|影院|猫眼|淘票票|书店|阅读|steam|鹰角|米哈游|库洛|哔哩哔哩|bilibili|腾讯|网易|apple|苹果|openai|chatgpt|google|claude|cursor|grok|网盘|keep|健身|运动|ktv|演出|演唱会|大麦/.test(combined)) {
    return 'entertainment';
  }
  if (/住房|物业|水电|燃气|电费|水费|话费|宽带|联通|移动|电信|房租|缴费|充值缴费|生活服务|快递|顺丰|菜鸟|丰巢|理发|洗衣|家政|超市|便利店|罗森|全家|7-?11|盒马|叮咚|山姆|沃尔玛|永辉|物美|菜市场|水果|生鲜|日用/.test(combined)) {
    return 'living';
  }
  if (/服饰|装扮|网购|购物|淘宝|天猫|京东|拼多多|唯品会|得物|抖音电商|快手小店|小红书|数码|电器|美妆|个护|母婴|家居|家具|鞋|包|日用百货|商业服务|百货/.test(combined)) {
    return 'shopping';
  }
  return 'other';
}

function parseAmountNumber(raw) {
  if (raw === null || raw === undefined) return NaN;
  const cleaned = String(raw)
    .replace(/[¥￥$€£₱,\s元]/g, '')
    .replace(/^\+/, '');
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : NaN;
}

function extractMonthFromDateCell(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/(\d{4})[-/.年](\d{1,2})/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (y >= 2015 && y <= 2099 && mo >= 1 && mo <= 12) {
      return `${y}-${String(mo).padStart(2, '0')}`;
    }
  }
  // Excel numeric date serial
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const iso = excelSerialToIsoDate(s);
    if (iso) return iso.slice(0, 7);
  }
  return '';
}

function detectBillSource(preambleText, headers, fileName) {
  const hint = `${fileName} ${preambleText} ${headers.join(' ')}`.toLowerCase();
  if (/支付宝|alipay|花呗/.test(hint)) {
    return { source: 'alipay', sourceLabel: '支付宝账单文件' };
  }
  if (/微信支付|微信账单|wechat|wxpay/.test(hint)) {
    return { source: 'wechat', sourceLabel: '微信支付账单文件' };
  }
  if (/信用卡|招商银行|工商银行|建设银行|农业银行|中国银行|交通银行|中信银行|浦发|广发|平安银行|兴业银行|光大银行|民生银行|credit|bank/.test(hint)) {
    return { source: 'card', sourceLabel: '银行卡账单文件' };
  }
  return { source: 'other', sourceLabel: '导入账单文件' };
}

function findHeaderRow(rows) {
  const limit = Math.min(rows.length, 45);
  for (let i = 0; i < limit; i++) {
    const cells = rows[i].map(c => String(c || '').replace(/\s+/g, ''));
    const joined = cells.join('|');
    const hasAmount = cells.some(c => /金额|支出|amount|实付/i.test(c));
    const hasTimeOrDir = cells.some(c => /交易时间|时间|日期|date|收\/支|交易对方|商户|商品/i.test(c));
    if (hasAmount && hasTimeOrDir && cells.filter(Boolean).length >= 3) {
      return { headerIdx: i, headers: cells, joined };
    }
  }
  return null;
}

function findColIdx(headers, patterns) {
  for (const pat of patterns) {
    const idx = headers.findIndex(h => pat.test(h));
    if (idx !== -1) return idx;
  }
  return -1;
}

export function tryAggregateStructuredRows(rows, { fileName = '', targetMonth = '' } = {}) {
  if (!Array.isArray(rows) || rows.length < 2) return null;

  const found = findHeaderRow(rows);
  if (!found) return null;

  const { headerIdx, headers } = found;
  const preambleText = rows.slice(0, headerIdx).map(r => r.join(' ')).join('\n');
  const { source, sourceLabel } = detectBillSource(preambleText, headers, fileName);

  const timeCol = findColIdx(headers, [/^交易时间$/, /交易时间|付款时间|记账日|日期|时间|date/i]);
  const dirCol = findColIdx(headers, [/^收\/支$/, /收\/?支|收支类型|借贷|方向|type/i]);
  const amountCol = findColIdx(headers, [/^金额\(元\)$/, /^金额$/, /实付金额|消费金额|支出金额|交易金额|金额|amount/i]);
  const catCol = findColIdx(headers, [/^交易分类$/, /交易分类|消费分类|分类|类别|category/i]);
  const txTypeCol = findColIdx(headers, [/^交易类型$/, /交易类型|摘要/i]);
  const counterpartyCol = findColIdx(headers, [/^交易对方$/, /交易对方|商户|收款方|对方名称|merchant/i]);
  const productCol = findColIdx(headers, [/^商品说明$/, /^商品$/, /商品说明|商品名称|交易说明|描述|description/i]);
  const statusCol = findColIdx(headers, [/^当前状态$/, /^交易状态$/, /状态|status/i]);
  const noteCol = findColIdx(headers, [/^备注$/, /备注|note|memo/i]);

  if (amountCol === -1) return null;

  const records = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;

    const rawAmount = parseAmountNumber(row[amountCol]);
    if (!Number.isFinite(rawAmount) || rawAmount === 0) continue;

    const dirVal = dirCol !== -1 ? String(row[dirCol] || '').trim() : '';
    const statusVal = statusCol !== -1 ? String(row[statusCol] || '').trim() : '';
    const txTypeVal = txTypeCol !== -1 ? String(row[txTypeCol] || '').trim() : '';
    const catVal = catCol !== -1 ? String(row[catCol] || '').trim() : '';
    const counterpartyVal = counterpartyCol !== -1 ? String(row[counterpartyCol] || '').trim() : '';
    const productVal = productCol !== -1 ? String(row[productCol] || '').trim() : '';
    const noteVal = noteCol !== -1 ? String(row[noteCol] || '').trim() : '';

    // Filter out closed / refunded / non-expense rows
    if (/交易关闭|已全额退款|退款成功|已撤单|失败|已取消/.test(statusVal)) continue;

    if (dirCol !== -1) {
      if (!/支出|借|消费|out|expense|debit/i.test(dirVal)) continue;
    } else {
      // Without direction column, ignore obvious income/refund/transfer-in items
      if (/收入|退款|转入|发红包退回|提现到银行卡/.test(`${txTypeVal} ${catVal} ${productVal}`)) continue;
      if (rawAmount < 0) {
        // Some bank exports use negative for expense, keep abs
      }
    }

    // Ignore pure financial transfers / wealth management if miscategorized
    if (/零钱通转入|余额宝转入|信用卡还款|提现|账户互转/.test(`${txTypeVal} ${catVal} ${productVal}`)) continue;

    const amount = Math.abs(rawAmount);
    if (amount <= 0) continue;

    const month = timeCol !== -1 ? extractMonthFromDateCell(row[timeCol]) : '';
    const category = classifyExpense(catVal, counterpartyVal, productVal, txTypeVal);

    records.push({
      month,
      amount,
      category,
      counterparty: counterpartyVal,
      product: productVal,
      note: noteVal
    });
  }

  if (records.length === 0) return null;

  // Group by month; prefer targetMonth if present, else pick the dominant month in the file
  const monthCounts = new Map();
  for (const r of records) {
    const key = r.month || targetMonth || 'unknown';
    monthCounts.set(key, (monthCounts.get(key) || 0) + 1);
  }

  let selectedMonth = targetMonth;
  let filtered = records;
  const distinctMonths = [...monthCounts.keys()].filter(k => k !== 'unknown');

  if (distinctMonths.length > 0) {
    if (targetMonth && monthCounts.has(targetMonth)) {
      selectedMonth = targetMonth;
      filtered = records.filter(r => !r.month || r.month === targetMonth);
    } else {
      distinctMonths.sort((a, b) => (monthCounts.get(b) || 0) - (monthCounts.get(a) || 0));
      selectedMonth = distinctMonths[0];
      filtered = records.filter(r => !r.month || r.month === selectedMonth);
    }
  }

  const catTotals = new Map();
  const detectedSet = new Set();
  let totalAmount = 0;

  for (const r of filtered) {
    totalAmount += r.amount;
    catTotals.set(r.category, (catTotals.get(r.category) || 0) + r.amount);

    const merchantText = `${r.counterparty} ${r.product} ${r.note}`;
    for (const m of KNOWN_SUB_MERCHANTS) {
      if (m.patterns.some(pat => pat.test(merchantText))) {
        detectedSet.add(m.keyword);
      }
    }
  }

  const categories = [...catTotals.entries()]
    .map(([type, amt]) => ({
      type,
      name: CATEGORY_META[type] || '其他消费',
      amount: Number(amt.toFixed(2))
    }))
    .filter(c => c.amount > 0)
    .sort((a, b) => b.amount - a.amount);

  const extraMonthHint = distinctMonths.length > 1
    ? `（文件含 ${distinctMonths.length} 个月，已汇总 ${selectedMonth}）`
    : '';

  return {
    parsedLocally: true,
    parserLabel: `本地精准解析 (${sourceLabel})`,
    data: {
      source,
      sourceLabel,
      month: /^\d{4}-\d{2}$/.test(selectedMonth) ? selectedMonth : (targetMonth || ''),
      totalAmount: Number(totalAmount.toFixed(2)),
      categories,
      detectedMerchants: [...detectedSet],
      note: `${fileName ? `${fileName.replace(/\.[^.]+$/, '').slice(0, 16)} · ` : ''}共 ${filtered.length} 笔支出${extraMonthHint}`.slice(0, 40)
    }
  };
}

// ---------- Unified File Entrypoint ----------

export function analyzeMonthlyBillFile({ fileBase64, fileName = '', mimeType = '', targetMonth = '' }) {
  const buf = Buffer.from(fileBase64, 'base64');
  const ext = String(fileName || '').toLowerCase().match(/(\.[a-z0-9]+)$/)?.[1] || '';
  const mime = String(mimeType || '').toLowerCase();

  // 1. XLSX (WeChat Pay / Alipay / Bank Excel)
  if (ext === '.xlsx' || mime.includes('spreadsheetml')) {
    try {
      const rows = parseXlsxRows(buf);
      const aggregated = tryAggregateStructuredRows(rows, { fileName, targetMonth });
      if (aggregated) return aggregated;
      // Fallback: serialize extracted sheet rows as clean text for AI parsing
      const textPreview = rows.slice(0, 400).map(r => r.join('\t')).join('\n').slice(0, 28000);
      if (textPreview.trim()) {
        return { parsedLocally: false, extractedText: textPreview, fileExt: ext };
      }
    } catch {
      // Fall through to binary attachment AI parsing
    }
    return {
      parsedLocally: false,
      binaryAttachment: { base64: fileBase64, mimeType: mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: fileName || 'bill.xlsx' }
    };
  }

  // 2. CSV / TSV (Alipay GBK/UTF-8 CSV, WeChat CSV, Bank CSV)
  if (ext === '.csv' || ext === '.tsv' || mime.includes('csv') || mime.includes('tab-separated')) {
    const text = decodeTextBuffer(buf);
    const delimiter = ext === '.tsv' || mime.includes('tab-separated') ? '\t' : ',';
    const rows = parseDelimitedRows(text, delimiter);
    const aggregated = tryAggregateStructuredRows(rows, { fileName, targetMonth });
    if (aggregated) return aggregated;
    return {
      parsedLocally: false,
      extractedText: text.slice(0, 28000),
      fileExt: ext
    };
  }

  // 3. Plain text / JSON / Markdown / HTML
  if (['.txt', '.json', '.md', '.log', '.html', '.htm'].includes(ext) || mime.startsWith('text/') || mime.includes('json')) {
    const text = decodeTextBuffer(buf);
    // Also check if a .txt file happens to be comma/tab delimited WeChat/Alipay export
    if (ext === '.txt' && /交易时间/.test(text)) {
      const delim = text.includes('\t') ? '\t' : ',';
      const rows = parseDelimitedRows(text, delim);
      const aggregated = tryAggregateStructuredRows(rows, { fileName, targetMonth });
      if (aggregated) return aggregated;
    }
    return {
      parsedLocally: false,
      extractedText: text.slice(0, 28000),
      fileExt: ext
    };
  }

  // 4. PDF / Legacy XLS / Other binary documents -> AI multimodal / CLI file reading
  return {
    parsedLocally: false,
    binaryAttachment: {
      base64: fileBase64,
      mimeType: mimeType || (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream'),
      fileName: fileName || (ext === '.pdf' ? 'bill.pdf' : `bill${ext || '.bin'}`)
    }
  };
}
