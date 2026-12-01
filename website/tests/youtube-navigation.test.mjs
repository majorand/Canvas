import test from 'node:test';
import assert from 'node:assert/strict';
import {youtubeDestination} from '../public/youtube-url.mjs';
const id='M7lc1UVf-VE';

test('YouTube links resolve to official pages while preserving useful navigation details',()=>{
  for(const [input,expected] of [
    ['https://youtu.be/'+id+'?t=45&list=one&index=2#comments','https://www.youtube.com/watch?v='+id+'&list=one&index=2&t=45#comments'],
    ['http://youtube.com/watch?v='+id+'&t=45#comments','https://www.youtube.com/watch?v='+id+'&t=45#comments'],
    ['https://m.youtube.com/shorts/'+id+'?feature=share','https://www.youtube.com/shorts/'+id+'?feature=share'],
    ['https://www.youtube.com/live/'+id,'https://www.youtube.com/live/'+id],
    ['https://music.youtube.com/watch?v='+id,'https://music.youtube.com/watch?v='+id],
    ['https://www.youtube.com/results?search_query=space','https://www.youtube.com/results?search_query=space'],
    ['https://www.youtube.com/','https://www.youtube.com/'],
    ['https://www.youtube.com/embed/'+id+'?start=45&list=one','https://www.youtube.com/watch?v='+id+'&list=one&t=45'],
    ['https://www.youtube-nocookie.com/embed/'+id+'?start=45','https://www.youtube.com/watch?v='+id+'&t=45'],
  ]) assert.deepEqual(youtubeDestination(input),{url:expected});
  assert.deepEqual(youtubeDestination('/watch?v='+id,'https://www.youtube.com/'),{url:'https://www.youtube.com/watch?v='+id});
  assert.deepEqual(youtubeDestination('https://www.google.com/url?q='+encodeURIComponent('https://youtu.be/'+id)),{url:'https://www.youtube.com/watch?v='+id});
  assert.deepEqual(youtubeDestination('https://google.com/url?url='+encodeURIComponent('https://www.youtube.com/results?search_query=space')),{url:'https://www.youtube.com/results?search_query=space'});
});

test('only exact official hosts and credential-free ordinary web links qualify for direct navigation',()=>{
  for(const value of [
    'https://youtube.com.evil.test/watch?v='+id,'https://evil-youtube.com/watch?v='+id,'https://www.google.com.evil.test/url?q='+encodeURIComponent('https://youtube.com/'),
    'javascript:alert(1)','data:text/html,test','file:///youtube.com','https://user:secret@youtube.com/watch?v='+id,'https://youtube.com:8443/watch?v='+id,
    'https://google.com/url?q='+encodeURIComponent('javascript:alert(1)'), 'https://google.com/url?q='+encodeURIComponent('https://example.com/'),
    'https://google.com/url?q='+encodeURIComponent('https://google.com/url?q='+encodeURIComponent('https://youtube.com/')),
    'https://youtu.be/not-a-valid-id','https://www.youtube-nocookie.com/embed/invalid','https://www.youtube.com/embed/','https://youtu.be/'+id+'/extra','https://www.youtube.com/embed/'+id+'/extra','https://www.youtube-nocookie.com/watch?v='+id,'https://example.com/','https://[',
  ])assert.equal(youtubeDestination(value),null,value);
  assert.equal(youtubeDestination('/relative'),null);
  assert.equal(youtubeDestination('/watch?v='+id,'https://example.com/'),null);
});
