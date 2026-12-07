import net from 'node:net';
import { chmod, lstat, mkdir, readFile, unlink, writeFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './lib/store.mjs';
import { createMenuBridge } from './lib/menubar-bridge.mjs';
import { TokenUsageReader } from './lib/token-usage.mjs';
import { GATEWAY_ORIGIN, GatewayUsageClient } from './lib/gateway-usage.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const directory=join(root,'.local/menu-bar');
const socketPath=join(directory,'control.sock');
const configPath=join(directory,'bridge.json');

async function main() {
  await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700);
  try {
    const info=await lstat(socketPath);
    if(!info.isSocket() || info.uid!==process.getuid())throw new Error('本地连接路径已被其他文件占用。');
    const active=await new Promise(resolve=>{
      const socket=net.createConnection(socketPath);
      socket.setTimeout(1000,()=>{socket.destroy();resolve(true);});
      socket.on('connect',()=>{socket.destroy();resolve(true);});
      socket.on('error',()=>resolve(false));
    });
    if(active){console.log('菜单栏执行桥已运行。');return;}
    await unlink(socketPath);
  } catch(error) {if(error.code!=='ENOENT')throw error;}
  const store=new Store(join(root,'.local/workbench.sqlite'));
  const usageReader=new TokenUsageReader({directory,gatewayClient:GATEWAY_ORIGIN ? new GatewayUsageClient() : undefined});
  const app=createMenuBridge({store,usageReader,testTokenPath:join(root,'.local/test-token.json')});
  await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(socketPath,resolve);});
  await chmod(socketPath,0o600);
  await writeFile(configPath+'.tmp',JSON.stringify({socketPath,token:app.token,pid:process.pid}),{mode:0o600});
  await rename(configPath+'.tmp',configPath);await chmod(configPath,0o600);
  let closing=false;
  const draftTimer=setInterval(()=>{app.drafts.sync().catch(()=>{});},15000);
  draftTimer.unref();
  void app.drafts.sync();
  const close=async()=>{
    if(closing)return;closing=true;
    clearInterval(draftTimer);
    if(app.drafts.pending)await app.drafts.pending;
    await app.close();store.close();
    await unlink(configPath).catch(()=>{});
    await unlink(socketPath).catch(()=>{});
    process.exit(0);
  };
  process.on('SIGINT',close);process.on('SIGTERM',close);
  usageReader.start(()=>store.list());
  console.log('菜单栏执行桥已就绪（本地连接，无网页服务）。');
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
