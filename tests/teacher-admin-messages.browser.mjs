// Runs the real pages with an isolated mailbox service; no production requests.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root=fileURLToPath(new URL('../',import.meta.url));
const accounts={'teacher-a':'a@example.invalid','teacher-b':'b@example.invalid',admin:'admin@example.invalid'};
const rows=Array.from({length:13},(_,i)=>({id:`old-${i}`,sender_id:'teacher-b',sender_email:accounts['teacher-b'],
 subject:`Other message ${i}`,body:'Colleague content',is_read:false,created_at:`2026-12-${String(i+1).padStart(2,'0')}T00:00:00Z`}));
let failSend=false,sent=0;
const server=createServer(async(req,res)=>{
 if(req.url==='/__mailbox'){
  let input='';for await(const chunk of req)input+=chunk;
  const {who,operation,params,filters,head,sort,range}=JSON.parse(input);
  const matches=rows.filter(row=>(who==='admin'||row.sender_id===who)&&filters.every(([key,value])=>row[key]===value));
  const result={data:[],error:null,count:null};
  if(!accounts[who])result.error={code:'42501'};
  else if(operation==='insert'){
   if(failSend)result.error={message:'fixture send failure'};
   else rows.push({id:`new-${++sent}`,sender_id:who,sender_email:accounts[who],is_read:false,created_at:'2026-12-18T17:30:00Z',...params});
  }else if(operation==='update'&&who==='admin')matches.forEach(row=>Object.assign(row,params));
  else if(operation==='read'){
   result.count=matches.length;
   for(const [field,ascending] of [...sort].reverse())matches.sort((a,b)=>String(a[field]).localeCompare(String(b[field]))*(ascending?1:-1));
   if(!head)result.data=matches.slice(range[0],range[1]+1);
  }
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));return;
 }
 try{
  const name=new URL(req.url,'http://localhost').pathname,file=path.resolve(root,'.'+(name==='/'?'/index.html':name));
  if(!file.startsWith(root))throw Error();
  const data=await readFile(file);res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream');res.end(data);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const origin=`http://127.0.0.1:${server.address().port}`;
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.IPAD_CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-gpu','--no-zygote']});
const fixture=await readFile(path.join(root,'tests/fixtures/reminder-browser.js'),'utf8');
const errors=[];
async function pageFor(account,admin=false){
 const page=await browser.newPage({viewport:{width:admin?1180:390,height:900},timezoneId:'America/Los_Angeles'});
 page.on('pageerror',error=>errors.push(error.message));
 await page.clock.setFixedTime(new Date('2026-12-11T03:00:00Z'));
 await page.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.fulfill({contentType:route.request().resourceType()==='stylesheet'?'text/css':'text/javascript',body:''}));
 await page.addInitScript({content:`localStorage.setItem('reminder-test-user',${JSON.stringify(account)});
${fixture}
(() => {
 const makeClient=window.supabase.createClient;
 window.supabase.createClient=(...args)=>{
  const client=makeClient(...args),original=client.from;
  client.from=name=>{
   if(name!=='teacher_admin_messages')return original(name);
   const request={operation:'read',filters:[],sort:[],range:[0,100]};
   const q={
    select(_fields,options){request.head=options?.head;return q;},
    insert(values){Object.assign(request,{operation:'insert',params:values});return q;},
    update(values){Object.assign(request,{operation:'update',params:values});return q;},
    eq(key,value){request.filters.push([key,value]);return q;},
    order(key,options){request.sort.push([key,options.ascending]);return q;},
    range(low,high){request.range=[low,high];return q;},
    then(yes,no){return client.auth.getSession().then(async ({data:{session}})=>{
     const response=await fetch('/__mailbox',{method:'POST',body:JSON.stringify({...request,who:session?.user?.id})});
     return response.json();
    }).then(yes,no);}
   };
   return q;
  };
  return client;
 };
})();`});
 await page.goto(origin+(admin?'/admin.html':'/'));
 await page.addStyleTag({content:'.hidden{display:none!important}*{box-sizing:border-box}'});
 if(!admin){
  await page.waitForFunction(()=>document.getElementById('userEmailDisplay').textContent.includes('@'));
  await page.evaluate(()=>previewHideReminder());
 }
 await page.locator('#app-loader').waitFor({state:'hidden'});
 return page;
}

try{
 const teacher=await pageFor('a');
 await teacher.locator('#tabBtn-messages').click();
 await teacher.getByText('暫時未有留言。',{exact:true}).waitFor();
 assert.equal(await teacher.locator('#messages-section li').count(),0);
 const box=await teacher.locator('#message-body').boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390&&box.height>50);
 const subject='<b>借用安排</b>',body='麻煩協助\n第二行';
 await teacher.getByLabel('主旨',{exact:true}).fill(subject);
 await teacher.getByLabel('留言內容',{exact:true}).fill(body);
 failSend=true;
 await teacher.getByRole('button',{name:'送出留言'}).click();
 await teacher.getByText('未能送出留言，內容已保留，請再試。').waitFor();
 assert.equal(await teacher.locator('#message-body').inputValue(),body);
 failSend=false;
 await teacher.evaluate(()=>{const form=document.getElementById('message-compose');form.requestSubmit();form.requestSubmit();});
 const own=teacher.locator('#message-history li');
 await own.getByText(subject,{exact:true}).waitFor();
 assert.equal(sent,1);assert.equal(await teacher.locator('#message-body').inputValue(),'');
 assert.equal(await own.locator('h4 b').count(),0);
 assert.equal(await own.locator('.message-body').textContent(),body);
 assert.match(await own.locator('time').innerText(),/19\/12\/2026.*01:30/);
 assert.equal(await own.locator('.message-state').textContent(),'未讀');
 console.log('PASS teachers send one message, preserve drafts on failure, see their own history and a mobile-friendly form');

 const admin=await pageFor('admin',true);
 await admin.locator('#tabBtn-messages').getByText('14 未讀').waitFor();
 await admin.locator('#tabBtn-messages').click();
 const inbox=admin.locator('#tab-messages');
 const item=inbox.locator('li').filter({hasText:subject});
 await item.waitFor();
 assert.equal(await inbox.locator('li').count(),12);
 assert.match(await item.innerText(),/a@example.invalid/);
 await inbox.getByRole('button',{name:'下一頁'}).click();
 await inbox.getByText('第 2 頁',{exact:true}).waitFor();
 assert.equal(await inbox.locator('li').count(),2);
 await inbox.getByRole('button',{name:'上一頁'}).click();
 await inbox.locator('#message-filter').selectOption('unread');
 await item.getByRole('button',{name:'標記已讀'}).click();
 await item.waitFor({state:'detached'});
 await admin.locator('#tabBtn-messages').getByText('13 未讀').waitFor();
 await inbox.locator('#message-filter').selectOption('read');
 await item.getByText('已讀',{exact:true}).waitFor();
 await teacher.getByRole('button',{name:'重新整理'}).click();
 await own.getByText('已讀',{exact:true}).waitFor();
 console.log('PASS admin inbox shows unread counts, sender, pagination and filters; marked messages show as read for their sender');

 await teacher.locator('#message-subject').fill('Discard my draft at logout');
 await teacher.evaluate(()=>emitReminderTestAuth('SIGNED_OUT','none'));
 await teacher.locator('#message-sign-in').waitFor();
 assert.equal(await own.count(),0);
 assert.equal(await teacher.locator('#message-subject').inputValue(),'');
 await teacher.evaluate(()=>emitReminderTestAuth('SIGNED_IN','b'));
 await teacher.getByText('Other message 12',{exact:true}).waitFor();
 assert.equal(await teacher.getByText(subject,{exact:true}).count(),0);
 await admin.evaluate(()=>emitReminderTestAuth('SIGNED_IN','b'));
 await admin.locator('#accessDeniedBlock').waitFor();
 assert.equal(await inbox.locator('li').count(),0);
 assert.deepEqual(errors,[]);
 console.log('PASS sign-out and account changes clear private content and block the admin view');
}finally{
 await browser.close();await new Promise(done=>server.close(done));
}
