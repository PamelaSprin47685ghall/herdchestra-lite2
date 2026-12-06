"""Real OMP Chat Completions cache-prefix smoke test against a loopback-only fake model.

Run from the repository root with no external network:
  unshare -Urn bash -c 'ip link set lo up; exec python3 "$@"' wire \
    scripts/smoke-qa-cache-wire.py "$PWD" /path/to/bun /path/to/omp/cli.js
"""
import os,sys,json,subprocess,tempfile,threading,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
repo,bun,cli=sys.argv[1:4]
cache_key_enabled=os.environ.get("LITE2_FIXTURE_CACHE_KEY","0")=="1"
frames=[]
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def do_POST(self):
  p=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  m=p.get('messages',[])
  t=json.dumps(m)
  tools=p.get('tools',[])
  names=[x.get('function',{}).get('name') for x in tools]
  child='QA-WITNESS-FORK' in t and 'You are QA' in t
  action=None
  for x in reversed(m):
   if x.get('role')=='tool':
    action=x.get('content',''); break
  n=len(frames)
  frames.append((child,p,action))
  call=None
  if child: call=('break',{'report':'offline report done'})
  elif 'todo' in names and 'read' in names:
   if not action: call=('todo', {'mode':'sync','role':'steward','path':'src/parser.go','task':'Read a real file before dispatch.','budget':{'kind':'unlimited'}})
   elif 'Entered sync Steward investigation' in action: call=('read',{'path':'README.md'})
   elif 'Herdchestra Lite2' in action: call=('break',{})
   elif 'Scope exited' in action: call=('todo',{'mode':'async','role':'qa','path':'/qa-cache','task':'QA-WITNESS-FORK','budget':{'kind':'unlimited'}})
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  def event(d,fin=None,usage=None):
   v={'id':f'chatcmpl-fixture-{n}','object':'chat.completion.chunk','created':int(time.time()),'model':'lite2-wire-fixture','choices':[{'index':0,'delta':d,'finish_reason':fin}] if not usage else [],**({'usage':usage} if usage else {})}
   self.wfile.write(('data: '+json.dumps(v)+'\n\n').encode())
  event({'role':'assistant'})
  if call: event({'tool_calls':[{'index':0,'id':f'call_fixture_{n}', 'type':'function','function':{'name':call[0],'arguments':json.dumps(call[1])}}]},'tool_calls')
  else: event({'content':'Offline complete.'},'stop')
  event({},usage={'prompt_tokens':200,'completion_tokens':20,'total_tokens':220,'prompt_tokens_details':{'cached_tokens':0}})
  self.wfile.write(b'data: [DONE]\n\n')
srv=ThreadingHTTPServer(('127.0.0.1',0),Handler)
threading.Thread(target=srv.serve_forever,daemon=True).start()
with tempfile.TemporaryDirectory() as h:
 Path(h,'models.yml').write_text(json.dumps({'providers':{'kw92':{'baseUrl':f'http://127.0.0.1:{srv.server_port}/v1','api':'openai-completions','auth':'none','models':[{'id':'lite2-wire-fixture','name':'Fixture','reasoning':True,'input':['text'],'contextWindow':100000,'maxTokens':4096,'compat':{'supportsPromptCacheKey':cache_key_enabled}}]}}}))
 env=dict(HOME=h,PATH='/usr/bin:/bin',TERM='xterm-256color',PI_CODING_AGENT_DIR=h)
 cmd=[bun,cli,'--offline','--mode','rpc','--provider','kw92','--model','lite2-wire-fixture','--thinking','medium','--session-dir',h+'/sessions','--no-extensions','--no-skills','--approval-mode','yolo','--extension',repo+'/host-omp/src/main.mjs']
 with open(h+'/err','w+') as err,open(h+'/events','w+') as out:
  proc=subprocess.Popen(cmd,cwd=repo,env=env,stdin=subprocess.PIPE,stdout=out,stderr=err,text=True)
  time.sleep(1)
  proc.stdin.write('{"id":"run","type":"prompt","message":"Exercise QA prefix parity offline."}\n');proc.stdin.flush()
  for i in range(90):
   if any(x[0] for x in frames) or proc.poll() is not None:break
   time.sleep(.1)
  proc.terminate();proc.wait(timeout=5)
  if not any(x[0] for x in frames):
   out.seek(0)
   for l in out:
    if 'errorMessage' in l or 'tool_execution_end' in l:
     q=json.loads(l); print(q.get('message',{}).get('errorMessage') or (q.get('toolName'),q.get('isError')))
   err.seek(0); print(err.read()[-1500:])
   raise SystemExit('no QA request')
child=next(i for i,f in enumerate(frames) if f[0])
p=next(f[1] for f in reversed(frames[:child]) if not f[0] and 'Scope exited' in str(f[2]))
q=frames[child][1]
pt={x['function']['name']:x for x in p['tools']};qt={x['function']['name']:x for x in q['tools']}
print('changed tools',sorted(set(pt)^set(qt)),[(n,pt[n]['function'].get('parameters')==qt[n]['function'].get('parameters')) for n in pt.keys()&qt.keys() if pt[n]!=qt[n]])
print('messages',len(p['messages']),len(q['messages']),next((i for i,(a,b) in enumerate(zip(p['messages'],q['messages'])) if a!=b),None))
assert q['messages'][:len(p['messages'])]==p['messages'],'conversation prefix differs'
assert p['tools']==q['tools'],'tool definitions differ'
assert bool(p.get('prompt_cache_key')) == cache_key_enabled, 'unexpected owner cache route support'
assert q.get('prompt_cache_key') == p.get('prompt_cache_key'), 'QA did not inherit the owner cache route'
assert {k:v for k,v in p.items() if k not in ('messages', 'tools')} == {k:v for k,v in q.items() if k not in ('messages', 'tools')}, 'request configuration differs'
print('PASS: identical serialized dispatch prefix and tools')
