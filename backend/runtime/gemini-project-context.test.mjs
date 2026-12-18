import test from 'node:test';
import assert from 'node:assert/strict';
import { EDITOR_BUDGET, localReadArgs, projectTurnView } from './gemini-project-context.mjs';

const file=(text,path='test.txt',range={})=>JSON.stringify({tool:'read_project_file',arguments:{path,...range},
  result:{path,sha256:'a'.repeat(64),text}});
const read=(s)=>JSON.parse(s.split('\n\n').at(-1)).result;

test('短交办原样传递。不能放入输入区的指令停止提交，绝不截掉末尾要求',()=>{
  assert.equal(projectTurnView(['要求','末尾'],[file('短文')]).text,['要求','末尾',file('短文')].join('\n\n'));
  assert.throws(()=>projectTurnView(['a'.repeat(32001)],[]),{code:'GEMINI_CONTEXT_TOO_LONG'});
  assert.throws(()=>projectTurnView(['原要求'],[JSON.stringify({tool:'edit_project_text',arguments:{newText:'文'.repeat(40000)},
    result:{error:'尚未应用'}})]),{code:'GEMINI_CONTEXT_TOO_LONG'});
});

test('多处行号和配套计划全部覆盖，决不把章节号当行号，超长历史不回传已写入的整份源码',()=>{
  const lines=Array.from({length:1200},(_,i)=>'段落 '+(i+1)+' 摘录。'.repeat(26));
  const plan=file('第2.1节，按第123–129、410、985行与 L1050 校对。','guide.md');
  const patch=JSON.stringify({tool:'apply_project_patch',arguments:{changes:[{path:'diagram.svg',baseSha256:null,content:'图稿'.repeat(50000)}]},
    result:{files:[{path:'diagram.svg',sha256:'b'.repeat(64)}]}});
  const {text,pages}=projectTurnView(['交办'],[plan,file(lines.join('\r\n')),patch]);
  assert.ok(text.length<=EDITOR_BUDGET && text.includes(plan));
  assert.ok(text.includes('diagram.svg') && !text.includes('图稿'));
  for(const n of [123,124,125,126,127,128,129,410,985,1050]) assert.ok(text.includes(lines[n-1]));
  assert.ok(!text.includes(lines[1]));
  assert.equal(pages[0].total,1200);
  assert.ok(pages[0].shown>10 && pages[0].shown<1200);
});

test('补读的行号仅用作显示范围，不能伪造本地路径、凭据或添加实际工具',()=>{
  const args={path:'p',startLine:3,endLine:6,startColumn:1};
  assert.deepEqual(localReadArgs('read_project_file',args),{path:'p'});
  assert.deepEqual(localReadArgs('read_project_file',{...args,claimId:'bogus'}),{path:'p',claimId:'bogus'});
  assert.equal(localReadArgs('apply_project_patch',args),args);
  for(const invalid of [{startLine:0},{endLine:10},{startLine:1.5},{startLine:4,endLine:1},{startLine:1,startColumn:-1}])
    assert.throws(()=>localReadArgs('read_project_file',invalid));
  const small=read(projectTurnView(['交办'],[file('甲\n乙\n丙\n丁','p',{startLine:2,endLine:3})]).text);
  assert.deepEqual(small.ranges,[{startLine:2,endLine:3,text:'乙\n丙'}]);
  assert.ok(read(projectTurnView(['交办'],[file('甲','p',{startLine:4})]).text).error);
});

test('超长单行可从下一列补读，Unicode 与换行完整且不超过编辑区',()=>{
  const source='汉语🦊<svg>"\\'.repeat(8300);
  let from=1,output='';
  for(let turn=0;turn<12;turn++){
    const {text}=projectTurnView(['读取资料'],[file(source,'one.svg',{startLine:1,startColumn:from})]);
    const part=read(text).ranges[0];
    assert.equal(part.startColumn,from);
    assert.ok(text.length<=EDITOR_BUDGET && part.text.isWellFormed());
    output+=part.text;
    if(!part.nextColumn) break;
    from=part.nextColumn;
  }
  assert.equal(output.length,source.length);
  assert.ok(output===source);
});
