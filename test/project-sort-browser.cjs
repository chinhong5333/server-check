// Canonical input: test/inputs/project-sort.example.json (preview_url, save_error, projects).
// This runs the existing local browser CLI; it never loads deployment configuration.
const {readFileSync}=require('node:fs');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const fixture=JSON.parse(readFileSync(path.join(__dirname,'inputs/project-sort.example.json'),'utf8'));
if(typeof fixture.preview_url!=='string'||!Array.isArray(fixture.projects)||fixture.projects.length<2)throw new Error('preview_url and at least two projects are required');
const script=readFileSync(path.join(__dirname,'project-sort-browser-flow.js'),'utf8');
const code=`async (page) => { const fixture = ${JSON.stringify(fixture)}; ${script} }`;
const cli='C:\\Users\\Zetta\\AppData\\Local\\npm-cache\\_npx\\31e32ef8478fbf80\\node_modules\\@playwright\\cli\\playwright-cli.js';
const result=spawnSync(process.execPath,[cli,'-s=project-drag','run-code',code],{encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
process.stdout.write(result.stdout??'');process.stderr.write(result.stderr??'');process.exitCode=result.status??1;
