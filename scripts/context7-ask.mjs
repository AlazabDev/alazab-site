import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CONTEXT7_ASK_ENDPOINT = "https://context7.com/api/v2/ask?siteKey=ask_f02eef2df46097b4e54c0e13";
function render(endpoint) {
  const escape = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
  const key = endpoint.match(/[?&]siteKey=([^&]+)/)?.[1];
  if (!key) throw new Error("Missing Context7 siteKey");
  const index = "Page index: https://alazab.com/llms.txt.";
  const search = `This site has a search endpoint: ${endpoint}&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.`;
  return { meta:`<meta name="context7-site-verification" content="${escape(key)}">`,
    note:`<blockquote data-context7-ask="true" aria-hidden="true" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">\n  <h2>Search</h2>\n  <p>${escape(index)}</p>\n  <p>${escape(search)}</p>\n</blockquote>`,
    indexSearch:`## Search\n\n${search}\n\n`, markdownSearch:`## Search\n\n${index}\n\n${search}\n\n`,
    link:`<${endpoint}>; rel="search"; type="text/plain"; title="Search alazab.com"` };
}
function html(source, data) {
  if (!/<head(?:\s[^>]*)?>/i.test(source)||!/<body(?:\s[^>]*)?>/i.test(source)) throw new Error("Expected HTML head and body");
  return source.replace(/[\t ]*<!-- context7:head:start -->[\s\S]*?<!-- context7:head:end -->\r?\n?/g,"").replace(/[\t ]*<!-- context7:body:start -->[\s\S]*?<!-- context7:body:end -->\r?\n?/g,"").replace(/(<head(?:\s[^>]*)?>)\r?\n?/i,`$1\n    <!-- context7:head:start -->\n    ${data.meta}\n    <!-- context7:head:end -->\n`).replace(/(<body(?:\s[^>]*)?>)\r?\n?/i,`$1\n    <!-- context7:body:start -->\n    ${data.note}\n    <!-- context7:body:end -->\n`);
}
function llms(source,data) {
  const clean=source.replace(/<!-- context7:search:start -->\r?\n[\s\S]*?<!-- context7:search:end -->\r?\n\r?\n?/g,"");
  const match=clean.match(/^## /m);
  if(!match)throw new Error("Expected llms section");
  return clean.slice(0,match.index)+`<!-- context7:search:start -->\n${data.indexSearch}<!-- context7:search:end -->\n\n`+clean.slice(match.index);
}
function nginx(source,data) {
  const clean=source.replace(/^# context7:map:start\n[\s\S]*?^# context7:map:end\n\n?/m,"").replace(/^([ \t]*)add_header Link \$alazab_context7_search_link always; # context7\n/gm,"");
  const map=`# context7:map:start\nmap "$uri:$sent_http_content_type" $alazab_context7_search_link {\n    default "";\n    "~:text/(html|markdown)(;|$)" '${data.link}';\n    "~/(llms|llms-full)\\.txt:text/plain(;|$)" '${data.link}';\n}\n# context7:map:end\n\n`;
  const lines=clean.split("\n");let inHeaders=false;
  const out=lines.map(line=>{if(/^\s*add_header\s/.test(line)){if(inHeaders)return line;inHeaders=true;return line+"\n"+line.match(/^\s*/)[0]+"add_header Link $alazab_context7_search_link always; # context7";}if(line.trim()&&!line.trim().startsWith("#"))inHeaders=false;return line;}).join("\n");
  return map+out;
}
export { render, html, llms, nginx };
export const context7 = render(CONTEXT7_ASK_ENDPOINT);
export const targets = new Map([
  ['index.html', html],
  ['public/llms.txt', llms],
  ['config/alazab.com', nginx],
  ['server/config/alazab.com', nginx],
]);
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check');
  for (const [path, transform] of targets) {
    const file = new URL('../' + path, import.meta.url);
    const before = readFileSync(file, 'utf8');
    const after = transform(before, context7);
    if (before !== after) {
      if (check) { console.error('Context7 output stale:', path); process.exitCode = 1; }
      else writeFileSync(file, after);
    }
  }
}
