import { googleFetch } from './google.mjs';
async function fetchAllFirestoreUsers(env, maxPages = 10) {
  const docs = [];
  let pageToken = '';
  for (let p = 0; p < maxPages; p++) {
    const url = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users?pageSize=300${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
    const res = await googleFetch(env,url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw Error('Directory unavailable');
    const data = await res.json();
    if (Array.isArray(data.documents)) docs.push(...data.documents);
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return docs;
}

function normGroup(g) {
  if (!g) return "";
  let s = String(g).trim().toLowerCase();
  s = s.replace(/феп/g, "fep")
       .replace(/фес/g, "fes")
       .replace(/феі/g, "fei")
       .replace(/фем/g, "fem")
       .replace(/фел/g, "fel")
       .replace(/жрн/g, "zhrn")
       .replace(/юрд/g, "yurd")
       .replace(/екп/g, "ekp");
  s = s.replace(/[\s\-_]/g, "");
  s = s.replace(/[сcs]$/g, "");
  return s;
}

export { fetchAllFirestoreUsers, normGroup };
