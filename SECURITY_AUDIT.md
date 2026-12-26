# Auditoria de segurança — Titanforge

Data: 02/12/2026  
Escopo: todos os arquivos do projeto fora de `.git`, incluindo dependências instaladas. O índice por arquivo registra 6.134 caminhos depois da inclusão deste relatório e do próprio índice. Os 5.348 arquivos em `node_modules`, 242 source maps e 27 arquivos `.tsbuildinfo` foram cobertos por metadados e SHA-256; não foram tratados como código próprio revisado.

## Resumo

Foram corrigidos quatro achados HIGH: exposição de HMR em todas as interfaces; ingestão OTLP sem limite e possibilidade de bind remoto sem autenticação; travessia de diretório por nome de tabela no armazenamento LSM; e XSS via atributos/tags HTML no SSR. A API agora usa loopback por padrão, só aceita Origins loopback/configuradas e exige `TITANFORGE_API_TOKEN` com pelo menos 32 bytes UTF-8 quando o processo escuta em endereço não loopback. O corpo OTLP tem limite de 10 MiB. Nenhum CRITICAL/HIGH conhecido permanece no modo local padrão e nas rotas diretas documentadas abaixo.

Esta foi uma revisão estática. Não executei testes, builds, lint, `npm audit` nem comandos de CI.

## Achados corrigidos

| ID | Severidade | Achado | Correção |
|---|---|---|---|
| TIT-H01 | HIGH | O servidor HMR escutava em todas as interfaces e transmitia o código compilado a qualquer cliente WebSocket. | Bind fixo em `127.0.0.1`; validação de Origin para conexões de navegador, aceitando apenas loopback. |
| TIT-H02 | HIGH | O endpoint OTLP acumulava o corpo completo sem limite. O servidor também podia ser vinculado publicamente sem autenticação; erros 500 retornavam detalhes internos. | Limite de 10 MiB com resposta 413; `listen(port)` usa loopback por padrão; binds não loopback exigem bearer token configurado em `TITANFORGE_API_TOKEN` com 32 bytes ou mais, comparado em tempo constante. Origins de navegador só são aceitas se forem loopback ou constarem em `TITANFORGE_ALLOWED_ORIGINS`. Erros 500 agora são genéricos. |
| TIT-H03 | HIGH | O nome de tabela era concatenado ao caminho do diretório e `DROP TABLE` removia recursivamente esse caminho. | Nomes limitados a identificadores ASCII de 1–128 caracteres, validação antes de gravar no WAL e verificação de confinamento do caminho. A validação também é aplicada ao replay do WAL. |
| TIT-H04 | HIGH | A renderização SSR aceitava atributos de evento, URLs executáveis e tags perigosas, permitindo XSS quando props ou nós vêm de conteúdo não confiável. | Atributos são validados; `on*`, `srcdoc` e URLs `javascript:`, `vbscript:`/`data:text/html` são omitidos; `srcset` é validado por candidato; tags inválidas e `script`, `iframe`, `object` e `embed` são rejeitadas. |

## Riscos restantes

- **Execução de código no IDE (MEDIUM):** o comando `run` avalia JavaScript/TypeScript com `new Function` no mesmo realm do aplicativo e não é um sandbox; laços infinitos também podem bloquear a interface. A documentação do código foi corrigida para explicitar isso. Execute apenas código confiável; não carregue projetos hostis como se estivessem isolados.
- **API OTLP e proxy (MEDIUM, condicional):** acesso direto a endereço remoto exige token, mas a aplicação não termina TLS. Se um reverse proxy expuser a instância vinculada a loopback, esse proxy deve aplicar autenticação e TLS. Instâncias loopback não autenticam clientes locais.
- **HMR local (MEDIUM):** qualquer processo local consegue alcançar o WebSocket loopback sem token. O filtro de Origin protege contra páginas web remotas comuns, não contra malware ou outro processo local.
- **Armazenamento local (MEDIUM):** WAL/SSTables são arquivos locais sem cifra; corrupção ou substituição por outro usuário local pode provocar falha/consumo excessivo de memória no replay. Não há coordenação entre processos usando o mesmo diretório.
- **Retenção e volume (MEDIUM):** spans aceitos não têm quota, retenção ou limite de taxa; consultas materializam spans em memória. O limite do corpo reduz a carga por requisição, mas consumidores autorizados podem acumular dados e memória.
- **Cadeia de dependências (MEDIUM):** o workflow usa tags mutáveis para GitHub Actions e `npm install`; versões transitivas dependem do lockfile. A vulnerabilidade atual das dependências não foi verificada porque `npm audit`/rede não foram usados.
- **Exposição atrás de proxy (HIGH, condicional):** se uma instância loopback for publicada por proxy sem autenticação, traces e consultas ficam acessíveis. Exija autenticação e TLS no proxy antes de expor qualquer rota.

## Cobertura e limitações

O índice `docs/AUDIT_FILE_COVERAGE.tsv` relaciona todos os arquivos físicos dentro do projeto, seus tamanhos, SHA-256 e profundidade da revisão. `.git` foi excluído; cada arquivo em `node_modules` e cada artefato gerado está registrado como `metadata-only`. Fontes, testes, documentação e configurações restantes receberam varredura estática por arquivo; caminhos críticos listados no índice tiveram revisão focada. O índice se autoidentifica sem hash, para evitar uma referência circular.

Não foram executados testes, builds, lint, typecheck, auditoria de pacotes nem validação de execução. As alterações foram comparadas estaticamente; a correção de tipagem e o comportamento em runtime continuam sem confirmação por build/teste.
