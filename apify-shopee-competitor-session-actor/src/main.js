
import { Actor } from 'apify';
import { PlaywrightCrawler, RequestQueue } from 'crawlee';

const ws=(v)=>String(v??'').replace(/\s+/g,' ').trim();
const sa=(v)=>String(v??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'');
const clean=(v)=>String(v??'').replace(/^[^0-9A-Za-z\u00C0-\u00FF]+|[^0-9A-Za-z\u00C0-\u00FF%+.-]+$/g,'').trim();
const slug=(v)=>sa(v).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').replace(/-+/g,'-');
const num=(v)=>v===null||v===undefined||v===''?null:(Number.isFinite(Number(String(v).replace(/,/g,'.')))?Number(String(v).replace(/,/g,'.')):null);
const price=(v)=>{const n=num(v);return n===null?null:Math.abs(n)>=100000?Number((n/100000).toFixed(2)):n;};
const parseJson=(v,f=null)=>{if(v&&typeof v==='object')return v;try{return JSON.parse(v);}catch{return f;}};
const STOP=new Set(['a','as','o','os','de','da','do','das','dos','e','em','com','para','por','sem','na','no','nas','nos','ou','um','uma','uns','umas','kit','unidade','unidades','und','un','bisnaga']);
const UNIT=new Set(['g','kg','mg','mcg','ml','l','capsula','capsulas','caps','cap','comprimido','comprimidos','cp','sache','saches']);
const mergeUnits=(arr)=>{const out=[];for(let i=0;i<arr.length;i+=1){const a=arr[i],b=arr[i+1];if(/^\d+(?:[.,]\d+)?$/.test(a)&&UNIT.has(sa(b).toLowerCase())){out.push(`${a}${b}`);i+=1;}else out.push(a);}return out;};
const makeKeyword=(name,max=4)=>{const norm=ws(name);if(!norm)return'';const parts=norm.split(/\s[-|]\s|[|]+|,\s+|\/\s+(?=[A-Za-z\u00C0-\u00FF])/).map(ws).filter(Boolean);for(const part of (parts.length?parts:[norm])){const toks=mergeUnits(part.split(/\s+/).map(clean).filter(Boolean)).filter((t)=>!STOP.has(sa(t).toLowerCase())).slice(0,max);if(toks.length)return toks.join(' ');}return norm.split(/\s+/).slice(0,max).join(' ');};
const reviewCount=(r)=>Array.isArray(r?.item_rating?.rating_count)?r.item_rating.rating_count.reduce((a,b)=>a+Number(b||0),0):num(r?.item_rating?.rcount_with_context??r?.cmt_count??r?.item_rating?.rating_count);
const cookieNorm=(c,d)=>{const n=ws(c?.name);if(!n)return null;const o={name:n,value:String(c?.value??''),domain:ws(c?.domain||d),path:ws(c?.path||'/'),secure:c?.secure!==undefined?Boolean(c.secure):true,httpOnly:c?.httpOnly!==undefined?Boolean(c.httpOnly):false};const e=c?.expires??c?.expirationDate;if(e!==undefined&&e!==null&&e!=='')o.expires=Number(e);if(c?.sameSite&&c.sameSite!=='unspecified')o.sameSite=c.sameSite;return o;};
const parseCookies=({jsonText,header,host})=>{const d=`.${String(host).replace(/^https?:\/\//,'').replace(/^www\./,'')}`;if(ws(jsonText)){const arr=parseJson(jsonText,[]);if(Array.isArray(arr))return arr.map((c)=>cookieNorm(c,d)).filter(Boolean);}if(ws(header))return String(header).split(';').map((p)=>p.trim()).filter(Boolean).map((p)=>{const i=p.indexOf('=');return i<1?null:cookieNorm({name:p.slice(0,i).trim(),value:p.slice(i+1).trim()},d);}).filter(Boolean);return[];};
const query=({keyword,page,size,sortBy})=>new URLSearchParams({by:String(sortBy||'relevancy'),keyword:String(keyword||''),limit:String(size||60),newest:String((page||0)*(size||60)),order:'desc',page_type:'search',scenario:'PAGE_GLOBAL_SEARCH',version:'2'}).toString();

await Actor.main(async()=>{
  const input=await Actor.getInput()||{};
  const host=ws(input.marketHost||'shopee.com.br').toLowerCase();
  const sortBy=ws(input.sortBy||'relevancy')||'relevancy';
  const maxPages=Math.max(1,Number(input.maxPagesPerKeyword)||1);
  const pageSize=Math.max(1,Math.min(Number(input.resultsPerPage)||60,60));
  const keywordMax=Math.max(1,Number(input.keywordMaxTokens)||4);
  const navMs=Math.max(15000,(Number(input.navigationTimeoutSecs)||45)*1000);
  const waitMs=Math.max(5000,(Number(input.waitForSearchResponseSecs)||20)*1000);
  const maxConcurrency=Math.max(1,Number(input.maxConcurrency)||2);
  const headless=input.headless!==false;
  const debug=Boolean(input.debugScreenshots);
  const poolStore=ws(input.sessionPoolStoreId||'shopee-br-session-pool');
  const poolKey=ws(input.sessionPoolStateKey||'SESSION_POOL_STATE');
  const bootstrap=parseCookies({jsonText:input.bootstrapCookiesJson,header:input.bootstrapCookieHeader,host});
  const rows=Array.isArray(input.products)?input.products:[];
  const products=rows.map((row,i)=>{const itemName=ws(row?.itemName||row?.item_name);const sourceKeyword=ws(row?.keyword||row?.searchKeyword||row?.search_keyword);const generated=makeKeyword(itemName,keywordMax);const keyword=ws(sourceKeyword||generated);return itemName&&keyword?{sourceId:ws(row?.sourceId||row?.source_id||row?.id||String(i+1)),itemName,sourceKeywordInput:sourceKeyword||null,generatedKeyword:generated,keyword,keywordMode:sourceKeyword?'input_override':'generated'}:null;}).filter(Boolean);
  if(!products.length)throw new Error('Input must include products with itemName.');
  const proxyConfiguration=await Actor.createProxyConfiguration(input.proxyConfiguration||{useApifyProxy:true,apifyProxyCountry:host.endsWith('.br')?'BR':undefined,apifyProxyGroups:['RESIDENTIAL']});
  const requestQueue=await RequestQueue.open();
  for(const p of products){for(let page=0;page<maxPages;page+=1){await requestQueue.addRequest({url:`https://${host}/search?keyword=${encodeURIComponent(p.keyword)}&page=${page}&sortBy=${encodeURIComponent(sortBy)}`,uniqueKey:`${p.sourceId}::${p.keyword}::${page}`,userData:{...p,host,sortBy,page,pageNumber:page+1,newest:page*pageSize,pageSize}});}}
  const seen=new Set();
  const crawler=new PlaywrightCrawler({
    requestQueue,
    proxyConfiguration,
    useSessionPool:true,
    persistCookiesPerSession:true,
    maxConcurrency,
    maxRequestRetries:1,
    requestHandlerTimeoutSecs:Math.ceil((navMs+waitMs+20000)/1000),
    sessionPoolOptions:{persistStateKeyValueStoreId:poolStore,persistStateKey:poolKey,maxPoolSize:100,sessionOptions:{maxAgeSecs:604800,maxUsageCount:100}},
    launchContext:{launchOptions:{headless}},
    preNavigationHooks:[async({page,session})=>{if(bootstrap.length&&session&&!session.userData?.bootstrapApplied){await page.context().addCookies(bootstrap);session.userData={...(session.userData||{}),bootstrapApplied:true};}}],
    requestHandler:async({page,request,session})=>{
      const u=request.userData;
      const apiUrl=`https://${u.host}/api/v4/search/search_items?${query({keyword:u.keyword,page:u.page,size:u.pageSize,sortBy:u.sortBy})}`;
      const waitResponse=page.waitForResponse((r)=>r.request().method()==='GET'&&r.url().includes('/api/v4/search/search_items'),{timeout:waitMs}).catch(()=>null);
      await page.goto(request.url,{waitUntil:'domcontentloaded',timeout:navMs});
      await page.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});
      await page.waitForTimeout(1500);
      let payload=null,status=null,url=null,via=null;
      const res=await waitResponse;
      if(res){status=res.status();url=res.url();if([401,403,429].includes(status))session?.markBad?.();payload=await res.json().catch(()=>null);if(payload)via='page_response';}
      if(!payload){
        const fallback=await page.evaluate(async(targetUrl)=>{
          try{
            const r=await fetch(targetUrl,{credentials:'include',headers:{accept:'application/json, text/plain, */*'}});
            return{status:r.status,url:r.url,bodyText:await r.text()};
          }catch(error){
            return{status:null,url:targetUrl,errorMessage:error?.message||String(error)};
          }
        },apiUrl);
        status=fallback.status;
        url=fallback.url;
        if([401,403,429].includes(Number(fallback.status)))session?.markBad?.();
        payload=parseJson(fallback.bodyText,null);
        via='page_fetch';
        if(!payload&&fallback.errorMessage)throw new Error(`Fallback fetch failed: ${fallback.errorMessage}`);
      }
      if(!payload){
        if(debug){
          const shot=await page.screenshot({fullPage:true,type:'png'});
          await Actor.setValue(`DEBUG-${Date.now()}-${slug(u.keyword)||'keyword'}-${u.pageNumber}`,shot,{contentType:'image/png'});
        }
        throw new Error(`No Shopee payload captured for ${u.keyword} page ${u.pageNumber}`);
      }
      const list=Array.isArray(payload.items)?payload.items:Array.isArray(payload.data?.items)?payload.data.items:Array.isArray(payload.response?.items)?payload.response.items:[];
      const fetchedAt=new Date().toISOString();
      const out=[];
      for(let i=0;i<list.length;i+=1){
        const row=list[i]||{};
        const raw=row.item_basic||row.item||row;
        const itemId=num(raw?.itemid??raw?.item_id);
        const shopId=num(raw?.shopid??raw?.shop_id);
        if(!itemId||!shopId)continue;
        const competitorKey=`${shopId}:${itemId}`;
        const dedupe=`${u.sourceId}::${u.keyword}::${competitorKey}`;
        if(seen.has(dedupe))continue;
        seen.add(dedupe);
        const name=ws(raw?.name??raw?.item_name);
        out.push({
          record_type:'competitor',source_id:u.sourceId,source_item_name:u.itemName,source_keyword_input:u.sourceKeywordInput,generated_keyword:u.generatedKeyword,keyword:u.keyword,keyword_mode:u.keywordMode,market_host:u.host,page_number:u.pageNumber,page_offset:u.newest,search_rank:u.newest+i+1,item_id:itemId,shop_id:shopId,competitor_key:competitorKey,item_name:name||null,item_url:`https://${u.host}/product/${shopId}/${itemId}`,item_slug:slug(name)||null,currency_guess:u.host.endsWith('.br')?'BRL':null,
          price_min_raw:raw?.price_min??raw?.price??null,price_min:price(raw?.price_min??raw?.price),price_max_raw:raw?.price_max??raw?.price??null,price_max:price(raw?.price_max??raw?.price),price_before_discount_raw:raw?.price_before_discount??raw?.price_before_discount_min??null,price_before_discount:price(raw?.price_before_discount??raw?.price_before_discount_min),historical_sold:num(raw?.historical_sold??raw?.sold??raw?.sold_count),stock:num(raw?.stock),rating_star:num(raw?.item_rating?.rating_star??raw?.rating_star),review_count:reviewCount(raw),liked_count:num(raw?.liked_count),shop_location:raw?.shop_location??null,brand:raw?.brand??null,is_official_shop:Boolean(raw?.is_official_shop),is_preferred_plus_seller:Boolean(raw?.is_preferred_plus_seller),is_shopee_verified:Boolean(raw?.shopee_verified),is_ad:Boolean(row?.adsid||raw?.ads_keyword||raw?.is_ad),image_id:raw?.image??null,created_at:raw?.ctime?new Date(Number(raw.ctime)*1000).toISOString():null,fetched_at:fetchedAt,captured_via:via,response_status:status,response_url:url
        });
      }
      if(!out.length)out.push({record_type:'empty',source_id:u.sourceId,source_item_name:u.itemName,source_keyword_input:u.sourceKeywordInput,generated_keyword:u.generatedKeyword,keyword:u.keyword,keyword_mode:u.keywordMode,market_host:u.host,page_number:u.pageNumber,page_offset:u.newest,fetched_at:fetchedAt,captured_via:via,response_status:status,response_url:url,message:'No competitor rows returned for this keyword page.'});
      await Actor.pushData(out);
    },
    failedRequestHandler:async({request,error})=>{
      const u=request.userData||{};
      await Actor.pushData({record_type:'error',source_id:u.sourceId||null,source_item_name:u.itemName||null,source_keyword_input:u.sourceKeywordInput||null,generated_keyword:u.generatedKeyword||null,keyword:u.keyword||null,keyword_mode:u.keywordMode||null,market_host:u.host||null,page_number:u.pageNumber||null,page_offset:u.newest||null,failed_url:request.url,error_message:error?.message||String(error),fetched_at:new Date().toISOString()});
    }
  });
  await crawler.run();
});
