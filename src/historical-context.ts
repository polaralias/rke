import { DatabaseSync } from "node:sqlite";
import { git } from "./io.js";
import { safeRelative } from "./paths.js";
import { containsSecret, isExcludedPath } from "./security.js";
import { MAX_SOURCE_BYTES } from "./source-evidence.js";

/** Read bounded blobs from the selected commit without checking out or executing its contents. */
export function historicalContext(root:string,query:string,asOf:string,limit:number,scope?:string,sourceOnly=false){
  if(!asOf.trim()||asOf.length>200||asOf.includes("\0"))throw Error("Select a Git commit or tag.");
  const commit=git(root,"rev-parse","--verify","--end-of-options",asOf+"^{commit}").stdout.trim();
  if(!/^[a-f0-9]{40,64}$/.test(commit))throw Error("Historical context requires an available Git commit or tag.");
  const terms=[...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu)??[])].slice(0,20);
  const boundary=scope?safeRelative(scope):undefined;
  const matches:Record<string,unknown>[]=[];
  let inspected=0,omitted=0;
  if(terms.length){
    const names=git(root,"grep","-Ilz","--no-textconv","-i","-F",...terms.flatMap(term=>["-e",term]),commit,"--",...boundary?[":(literal)"+boundary]:[]);
    if(names.code!==0&&names.code!==1)throw Error("Historical candidate enumeration exceeded its limits or failed.");
    const db=new DatabaseSync(":memory:");
    try{
      db.exec("CREATE VIRTUAL TABLE passages USING fts5(path,body,start UNINDEXED,finish UNINDEXED)");
      const insert=db.prepare("INSERT INTO passages VALUES(?,?,?,?)");
      for(const name of names.stdout.split("\0").filter(Boolean)){
        if(!name.startsWith(commit+":"))continue;
        const path=safeRelative(name.slice(commit.length+1));
        if(isExcludedPath(path)||sourceOnly&&!/\.(?:[cm]?[jt]sx?|py|go|rs|cpp|java|cs|rb|php|c|h)$/i.test(path))continue;
        if(inspected>=64){omitted++;continue;}
        inspected++;
        const identity=commit+":"+path,size=git(root,"cat-file","-s",identity);
        if(size.code||Number(size.stdout)>MAX_SOURCE_BYTES){omitted++;continue;}
        const blob=git(root,"cat-file","blob",identity);
        if(blob.code||blob.stdout.includes("\0")||containsSecret(blob.stdout)){omitted++;continue;}
        const lines=blob.stdout.split(/\r?\n/);
        for(let i=0;i<lines.length;i+=64)insert.run(path,lines.slice(i,i+80).join("\n"),i+1,Math.min(i+80,lines.length));
      }
      const queryTerms=terms.map(term=>'"'+term+'"').join(" OR ");
      const rows=db.prepare("WITH hits AS MATERIALIZED (SELECT path,start AS startLine,finish AS endLine,snippet(passages,1,'','',' … ',28) AS excerpt,bm25(passages,2.5,1,0,0) AS rank FROM passages WHERE passages MATCH ?),ranked AS (SELECT *,row_number() OVER (PARTITION BY path ORDER BY rank,startLine) AS n FROM hits) SELECT path,startLine,endLine,excerpt,rank FROM ranked WHERE n=1 ORDER BY rank,path LIMIT ?").all(queryTerms,limit);
      matches.push(...rows);
    }finally{db.close();}
  }
  return {result:"context-found",query,revision:commit,asOf,matches,coverage:{inspected,omitted,limit:64}};
}
