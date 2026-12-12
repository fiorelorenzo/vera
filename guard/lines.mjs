// Line framing for the MCP pipes, exactly as the SDK frames them on the other side: a line ends at "\n" and a trailing "\r" is
// dropped. `node:readline` also ends a line at U+2028, U+2029 and a lone "\r", all of which JSON allows inside a string, so a page
// title or a typed value that carried one reached the shim as two half-messages that neither side could parse (the message was
// lost, and a half-line passed through unexamined). Splitting where the peers split removes the difference.

/** Calls `onLine` for every complete line of `stream`, and for a last unterminated one at the end. */
export function onLines(stream, onLine) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
  stream.on("end", () => {
    if (buf !== "") onLine(buf.endsWith("\r") ? buf.slice(0, -1) : buf);
    buf = "";
  });
}
