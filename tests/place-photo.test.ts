import {strict as assert} from 'node:assert';
import {freshPlacePhoto,selectedPlaceId} from '../supabase/functions/_shared/place-photo.ts';

const details={restaurant:'Live restaurant',venues:[{name:'Another',placeId:'wrong'},{name:'Live restaurant',placeId:'ChIJ_test'}]};
Deno.test('A chosen restaurant, including on a cancelled plan, uses its own saved place ID',()=>{
  assert.equal(selectedPlaceId(details),'ChIJ_test');
  assert.equal(selectedPlaceId({...details,restaurant:''}),null);
  assert.equal(selectedPlaceId({...details,cancelled:true}),'ChIJ_test');
  assert.equal(selectedPlaceId({...details,restaurant:'Unknown'}),null);
  assert.equal(selectedPlaceId({...details,venues:[{name:'Live restaurant',placeId:'../secret'}]}),null);
});

function provider(photo:any={name:'places/ChIJ_test/photos/fresh',googleMapsUri:'https://www.google.com/maps/photo/example',authorAttributions:[{displayName:'Photographer',uri:'https://www.google.com/maps/contrib/123'}]},media:any={photoUri:'https://lh3.googleusercontent.com/restaurant'}) {
  const calls:{url:string;options:RequestInit}[]=[];
  const request=(url:RequestInfo | URL,options:RequestInit={})=>{
    calls.push({url:String(url),options});
    return Promise.resolve(Response.json(calls.length%2===1?{photos:photo?[photo]:[]} : media));
  };
  return {calls,request:request as typeof fetch};
}
Deno.test('Resolve a fresh photo reference each time, resize to 800 and retain credits without exposing the key',async()=>{
  const mock=provider();
  const result=await freshPlacePhoto('ChIJ_test','private-test-key',mock.request);
  await freshPlacePhoto('ChIJ_test','private-test-key',mock.request);
  assert.equal(mock.calls.length,4);
  assert.equal(mock.calls[0].url,mock.calls[2].url);
  assert.equal(mock.calls[0].options.cache,'no-store');
  const fields=new Headers(mock.calls[0].options.headers).get('X-Goog-FieldMask');
  assert.equal(fields,'photos');
  assert.match(mock.calls[1].url,/maxWidthPx=800/);
  assert(!JSON.stringify(result).includes('private-test-key'));
  assert.equal(result.photo?.authors[0].name,'Photographer');
  assert.match(result.photo!.source!,/google.com\/maps\/photo/);
});
Deno.test('No photo is a valid result, and malicious provider URLs/references are rejected',async()=>{
  const empty=provider(null);assert.deepEqual(await freshPlacePhoto('ChIJ_test','key',empty.request),{photo:null});
  assert.deepEqual(empty.calls.map(call=>new Headers(call.options.headers).get('X-Goog-FieldMask')),['photos','websiteUri']);
  const wrong=provider({name:'places/other/photos/stale'});
  await assert.rejects(()=>freshPlacePhoto('ChIJ_test','key',wrong.request));assert.equal(wrong.calls.length,1);
  const evil=provider(undefined,{photoUri:'https://googleusercontent.com.evil.test/photo'});
  await assert.rejects(()=>freshPlacePhoto('ChIJ_test','key',evil.request));
  const badAuthor=provider({name:'places/ChIJ_test/photos/fresh',googleMapsUri:'javascript:alert(1)',authorAttributions:[{displayName:'Name',uri:'https://evil.test/'}]});
  const clean=await freshPlacePhoto('ChIJ_test','key',badAuthor.request);
  assert.equal(clean.photo?.source,undefined);assert.equal(clean.photo?.authors[0].uri,undefined);
});
Deno.test('Provider errors fail closed without redirecting to arbitrary hosts',async()=>{
  const fail=(()=>Promise.resolve(new Response('Unavailable',{status:503}))) as typeof fetch;
  await assert.rejects(()=>freshPlacePhoto('ChIJ_test','key',fail));
  await assert.rejects(()=>freshPlacePhoto('../etc','key',fail));
});
Deno.test('Prefer a usable landscape Google photo over a tiny logo-sized image',async()=>{
  let media='';
  const request=(async(url:any)=>{
    if(String(url).includes('/media')){media=String(url);return Response.json({photoUri:'https://lh3.googleusercontent.com/dining-room'});}
    return Response.json({photos:[{name:'places/test/photos/small',widthPx:100,heightPx:100},{name:'places/test/photos/landscape',widthPx:1600,heightPx:900}]});
  }) as typeof fetch;
  await freshPlacePhoto('test','key',request);assert.match(media,/photos\/landscape/);
});
Deno.test('Browsing requests smaller photos without changing the invitation default',async()=>{
  const mock=provider();
  await freshPlacePhoto('ChIJ_test','key',mock.request,undefined,480);
  assert.match(mock.calls[1].url,/maxWidthPx=480/);
});

Deno.test('Browsing skips a foreign resource and uses website Details after its one eligible media call fails', async () => {
  const calls: string[] = [];
  const request = (async (input, init) => {
    const fields = new Headers(init?.headers).get('X-Goog-FieldMask');
    calls.push(fields || new URL(String(input)).pathname);
    if (fields === 'photos') return Response.json({photos: [
      {name: 'places/other/photos/wrong'}, {name: 'places/test/photos/first'}, {name: 'places/test/photos/second'},
    ]});
    if (fields === 'websiteUri') return Response.json({websiteUri: 'https://restaurant.example/'});
    return new Response(null, {status: 404});
  }) as typeof fetch;
  const website = (source: string) => Promise.resolve({photo: {kind: 'website', source, authors: [], url: source + 'room.jpg'}});
  assert.equal((await freshPlacePhoto('test', 'key', request, website)).photo?.url, 'https://restaurant.example/room.jpg');
  assert.deepEqual(calls, ['photos', '/v1/places/test/photos/first/media', 'websiteUri']);
});
