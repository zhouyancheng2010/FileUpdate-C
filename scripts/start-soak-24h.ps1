$root = 'I:\安装包\FileUpdate\FileUpdate（C++）'
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$env:FU_WEB_URL = 'http://127.0.0.1:980'
$env:FU_CONFIG = 'D:\Program Files\FileUpdate\data\config.json'
$env:FU_SOAK_ROOT = 'I:\Temp\FileUpdate-Regression'
$env:FU_SOAK_LOG = 'C:\Windows\Temp\soak-web-1015.jsonl'
& $node (Join-Path $root 'scripts\soak-web.js') 24
