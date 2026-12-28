'use strict';
// Publish only public web assets. SQL, tests, credentials and server implementation stay out of the public site.
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=path.join(root,'dist');
fs.rmSync(out,{recursive:true,force:true}); fs.mkdirSync(out,{recursive:true});
for(const name of ['index.html','app.js','service-worker.js','manifest.json','favicon.ico','styles','services','taiwan_hot_stock_category_database_2026.json',...fs.readdirSync(root).filter(n=>n.startsWith('rise-logo-'))]){
  fs.cpSync(path.join(root,name),path.join(out,name),{recursive:true});
}
console.log('Public build complete.');
