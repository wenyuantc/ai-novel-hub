import pytest
from tests.test_managed_stdio_workflow import catalog_path
from tests.test_oauth import start, finish, mock_identity
from tests.helpers import register
from tests.test_system_settings import save_settings

@pytest.fixture
def settings_overrides(catalog_path):
    values = {'mcp_stdio_catalog': str(catalog_path)}
    for provider in ('github', 'linuxdo'):
        values.update({f'oauth_{provider}_client_id': provider+'-id',
                       f'oauth_{provider}_client_secret': 'fixture-secret',
                       f'oauth_{provider}_redirect_uri': f'https://books.example/api/v1/auth/oauth/{provider}/callback'})
    return values

@pytest.mark.parametrize('provider', ['github', 'linuxdo'])
async def test_independent_rollbacks(app, client, make_client, system_admin, provider, mock_identity):
    user = await register(client, 'closeout-author', 'password-1')
    assert (await finish(client, await start(client, provider, 'bind'), provider)).headers['location'].endswith('=bound')
    pending_client = make_client()
    pending = await start(pending_client, provider)
    base = '/api/v1/mcp-plugins'
    local = await client.post(base+'/catalog/stats/enable')
    assert local.status_code == 200, local.text
    plugin = f"{base}/{local.json()['id']}"
    assert (await client.post(plugin+'/refresh')).is_success
    remote = await client.post(base, json={'name':'remote-tool', 'url':'https://mcp.example.com/mcp'})
    assert remote.status_code == 201, remote.text
    remote_path = f"{base}/{remote.json()['id']}"
    fields = ('client_id', 'client_secret', 'redirect_uri')
    saved = {field: getattr(app.state.settings, f'oauth_{provider}_{field}') for field in fields}
    for field in fields:
        setattr(app.state.settings, f'oauth_{provider}_{field}', '')
    assert provider not in (await client.get('/api/v1/auth/oauth/providers')).json()['providers']
    assert (await pending_client.post(f'/api/v1/auth/oauth/{provider}/start')).status_code == 400
    assert 'oauth=error' in (await finish(pending_client, pending, provider)).headers['location']
    password_client = make_client()
    login = await password_client.post('/api/v1/auth/login', json={'username':'closeout-author','password':'password-1'})
    assert login.status_code == 200 and login.json()['id'] == user['id']
    call_body = {'tool':'count_characters','arguments':{'text':'ab cd'}}
    called = await password_client.post(plugin+'/call', json=call_body)
    assert called.status_code == 200 and called.json()['text'] == '4', called.text
    saved_catalog = app.state.settings.mcp_stdio_catalog
    app.state.settings.mcp_stdio_catalog = ''
    assert (await client.get(base+'/catalog')).json() == []
    rejected = await client.post(plugin+'/call', json=call_body)
    assert rejected.status_code == 400, rejected.text
    for field, value in saved.items():
        setattr(app.state.settings, f'oauth_{provider}_{field}', value)
    oauth_client = make_client()
    result = await finish(oauth_client, await start(oauth_client, provider), provider)
    assert result.headers['location'].endswith('=success'), result.headers['location']
    assert (await oauth_client.get('/api/v1/auth/me')).json()['id'] == user['id']
    assert (await oauth_client.get(remote_path)).json()['url'] == 'https://mcp.example.com/mcp'
    app.state.settings.mcp_stdio_catalog = saved_catalog
    assert (await client.post(plugin+'/call', json=call_body)).status_code == 200
    await save_settings(system_admin, mcp_enabled=False)
    assert (await client.post(plugin+'/call', json=call_body)).status_code == 403
    assert (await client.post(remote_path+'/call', json={'tool':'lookup','arguments':{}})).status_code == 403
    assert (await oauth_client.get('/api/v1/auth/me')).json()['id'] == user['id']
