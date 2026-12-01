import http from 'node:http';
import {randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {stdin,stdout} from 'node:process';

const input=createInterface({input:stdin,output:stdout});
const clientId=process.env.GOOGLE_CLIENT_ID||await input.question('Google OAuth client ID: ');
const clientSecret=process.env.GOOGLE_CLIENT_SECRET||await input.question('Google OAuth client secret (local only): ');input.close();
if(!clientId||!clientSecret)throw new Error('Both OAuth credentials are required.');
const redirect='http://localhost:3456/callback',state=randomBytes(32).toString('hex'),verifier=randomBytes(32).toString('base64url');
const auth=new URL('https://accounts.google.com/o/oauth2/v2/auth');
auth.search=new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:'code',access_type:'offline',prompt:'consent',scope:'https://www.googleapis.com/auth/drive',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}).toString();
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,redirect);
  if(url.pathname!=='/callback'){res.writeHead(404).end();return;}
  const received=url.searchParams.get('state')||'';
  if(received.length!==state.length||!timingSafeEqual(Buffer.from(received),Buffer.from(state))){res.writeHead(400).end('Invalid OAuth state.');return;}
  if(url.searchParams.has('error')){res.writeHead(400).end('Authorization cancelled.');server.close();return;}
  try{
    const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code:url.searchParams.get('code')||'',client_id:clientId,client_secret:clientSecret,redirect_uri:redirect,grant_type:'authorization_code',code_verifier:verifier}),signal:AbortSignal.timeout(20000)});
    const data=await response.json();if(!response.ok||!data.refresh_token)throw new Error('No refresh token returned. Check credentials and consent.');
    console.log('\nGOOGLE_REFRESH_TOKEN='+data.refresh_token+'\nStore this privately in your environment. Do not commit it.');
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}).end('Authorization complete. Return to the terminal and close this tab.');
  }catch(error){console.error(error.message);res.writeHead(500).end('Token exchange failed. Check the terminal.');}
  finally{server.close();}
});
server.listen(3456,'localhost',()=>console.log('Open this URL in your browser:\n'+auth+'\nWaiting at '+redirect));
const timeout=setTimeout(()=>server.close(),5*60000);timeout.unref();server.on('close',()=>clearTimeout(timeout));
