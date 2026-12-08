# 升级时直接绕过代理
```bash
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
  -u http_proxy -u https_proxy -u all_proxy \
  npm install -g @openai/codex@latest
```