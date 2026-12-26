"""Portable standard-library completion client; caller supplies secrets at runtime."""
import hashlib,hmac,json,urllib.request,urllib.error,datetime,os,re
from urllib.parse import urlparse
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None

def notify(endpoint, site_token, hmac_key, event_id, provider, run_id, status, artifact_digest=None, timestamp=None):
    parsed=urlparse(endpoint)
    if parsed.scheme!='https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path!='/api/v1/completion':
        raise ValueError('use exact trusted HTTPS completion endpoint')
    if not re.fullmatch(r'[a-f0-9]{64}', hmac_key): raise ValueError('invalid HMAC key format')
    event={'schema':'completion.v1','event_id':event_id,'provider':provider,'run_id':run_id,'status':status,'timestamp':timestamp or datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}
    if artifact_digest is not None: event['artifact_digest']=artifact_digest
    raw=json.dumps(event,separators=(',',':'),sort_keys=True).encode()
    signature='sha256='+hmac.new(bytes.fromhex(hmac_key),raw,hashlib.sha256).hexdigest()
    headers={'Content-Type':'application/json','OAI-Sites-Authorization':'Bearer '+site_token,'X-Completion-Signature':signature}
    req=urllib.request.Request(endpoint,raw,headers,method='POST')
    try:
        with urllib.request.build_opener(NoRedirect).open(req,timeout=15) as resp: return resp.status,json.loads(resp.read(4096))
    except urllib.error.HTTPError as err: return err.code,{'error':'notification_not_confirmed'}
    except (OSError,ValueError): return 0,{'error':'notification_not_confirmed'}

def kaggle_notify(endpoint,event_id,run_id,status,artifact_digest=None,timestamp=None):
    from kaggle_secrets import UserSecretsClient
    secrets=UserSecretsClient()
    return notify(endpoint,secrets.get_secret('COMPLETION_SITE_TOKEN'),secrets.get_secret('COMPLETION_HMAC_KEY'),event_id,'kaggle',run_id,status,artifact_digest,timestamp)
