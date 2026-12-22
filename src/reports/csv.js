'use strict';

// CSV text for Excel and Sheets: byte order mark, every cell quoted, CRLF lines.
function cell(value) {
  let text = String(value ?? '');
  // A course name such as =HYPERLINK(...) must stay text when the file is opened.
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
const toCsv = rows => `\uFEFF${rows.map(row => row.map(cell).join(',')).join('\r\n')}`;

module.exports = { toCsv };
