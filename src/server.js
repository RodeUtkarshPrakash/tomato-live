import { createApp } from './app.js';
const backend=createApp();
const port=Number(process.env.PORT||3000);
const server=backend.app.listen(port,'0.0.0.0',()=>console.log('Tomato Live listening on port '+port));
const stop=()=>{
  backend.close();
  server.close(()=>process.exit(0));
  setTimeout(()=>process.exit(0),5000).unref();
};
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
