const hosts=new Set(['youtu.be','youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtube-nocookie.com','www.youtube-nocookie.com']);
const videoId=/^[A-Za-z0-9_-]{11}$/;
function publicWebUrl(input,base) {
  try {
    const url=new URL(String(input),base);
    return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.port?url:null;
  } catch {return null;}
}

// Normal official-site navigation only: no embedded player, API, or relay.
export function youtubeDestination(input,base) {
  let url=publicWebUrl(input,base);
  if(!url)return null;
  if(['google.com','www.google.com'].includes(url.hostname)&&url.pathname==='/url'){
    url=publicWebUrl(url.searchParams.get('q')||url.searchParams.get('url'));
    if(!url)return null;
  }
  if(!hosts.has(url.hostname))return null;
  const parts=url.pathname.split('/').filter(Boolean);
  const noCookie=url.hostname==='youtube-nocookie.com'||url.hostname==='www.youtube-nocookie.com';
  if(noCookie&&parts[0]!=='embed')return null;
  const legacyEmbed=parts[0]==='embed';
  const shortLink=url.hostname==='youtu.be';
  if(legacyEmbed||shortLink){
    const id=shortLink?parts[0]:parts[1];
    if(parts.length!==(shortLink?1:2)||!videoId.test(id||''))return null;
    const direct=new URL('https://www.youtube.com/watch');
    direct.searchParams.set('v',id);
    for(const key of ['list','index','t'])if(url.searchParams.has(key))direct.searchParams.set(key,url.searchParams.get(key));
    if(!direct.searchParams.has('t')&&url.searchParams.has('start'))direct.searchParams.set('t',url.searchParams.get('start'));
    direct.hash=url.hash;url=direct;
  }else{
    url.protocol='https:';
    if(url.hostname==='youtube.com'||url.hostname==='m.youtube.com')url.hostname='www.youtube.com';
  }
  return {url:url.href};
}
