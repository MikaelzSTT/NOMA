# Importação de produtos do Mercado Livre no Admin

## Investigação e viabilidade

O formulário de novo produto utiliza `POST /api/admin/product-url-preview` e
`lib/product-import/url-importer.ts`. O problema estava na extração genérica de
HTML: ela aceitava o título da página e o primeiro número com formato monetário,
inclusive em uma página de verificação. O fluxo de importações por fornecedores
em `services/url-import.ts` é separado e não foi alterado.

Na investigação do link `https://www.mercadolivre.com.br/rack-para-tv-85-pol-flynt-219cm-3-portas-off-white-e-natural/p/MLB41676837`:

- A consulta HTTP sem sessão foi redirecionada para `/gz/account-verification?go=...`, com HTTP 200 e sem JSON-LD de produto.
- `GET https://api.mercadolibre.com/products/MLB41676837` sem autenticação retornou HTTP 401.
- Nenhuma variável própria do Mercado Livre estava configurada nos arquivos locais de ambiente inspecionados. Os valores de outros segredos não foram exibidos nem usados na consulta.

Assim, não é possível prometer a extração desse produto neste ambiente sem uma
autorização própria do Mercado Livre. O comportamento correto nessas condições
é um erro claro, sem preencher o formulário com dados da verificação.

## Acesso à API oficial

A documentação oficial orienta o envio de um access token no cabeçalho
`Authorization: Bearer ...`, inclusive nas consultas a recursos públicos.
O acesso depende da aplicação, das permissões concedidas e do recurso consultado.
Uma conta autorizada não garante acesso irrestrito aos anúncios de terceiros.

Para habilitar a consulta autenticada:

1. Cadastre uma aplicação própria no DevCenter do Mercado Livre, com sua URL de retorno HTTPS e permissões de leitura compatíveis com as consultas necessárias.
2. Execute o fluxo OAuth de autorização da conta e troque o código por um access token usando as credenciais dessa aplicação.
3. Configure **somente no servidor** `MERCADO_LIVRE_ACCESS_TOKEN` com esse token. Não use prefixos públicos e não envie o valor pelo formulário ou em URLs.
4. Quando o token expirar ou for revogado, renove-o pelo fluxo oficial e atualize a configuração. Esta entrega não implementa cadastro de aplicação, callback OAuth, armazenamento de refresh token ou renovação automática.

Nenhuma credencial nova foi criada nem configurada nesta entrega. A integração
não lê `MERCADO_PAGO_ACCESS_TOKEN`, cookies de navegador, senhas ou sessões do
Mercado Livre. As credenciais e os fluxos de Mercado Pago permanecem independentes.

Referências oficiais:

- [Autenticação e autorização](https://developers.mercadolivre.com.br/pt_br/autenticacao-e-autorizacao)
- [Recomendações de autenticação e token](https://developers.mercadolivre.com.br/pt_br/autenticacao-e-autorizacao/desenvolvimento-seguro)
- [Produtos de catálogo, produtos filhos e oferta em destaque](https://developers.mercadolivre.com.br/pt_br/buscador-de-produtos)
- [Consulta de itens](https://developers.mercadolivre.com.br/pt_br/itens-e-buscas)
- [Variações e seus atributos](https://developers.mercadolivre.com.br/pt_br/produto-consulta-de-usuarios/variacoes)

## Comportamento implementado

Com token configurado, a consulta prioriza a API e usa apenas operações GET:

- Anúncio com ID `MLB-...`: `/items/{id}?include_attributes=all` e `/items/{id}/description`.
- Catálogo com `/p/MLB...`: `/products/{id}` e o anúncio indicado em `buy_box_winner.item_id`. Se o link trouxer `wid`, a oferta selecionada é respeitada. O anúncio retornado deve pertencer ao catálogo solicitado.
- Categoria de origem: `/categories/{id}`, quando o ID estiver disponível. A sugestão usa as categorias atuais da NOMA, `moveis` e `colchoes`, e continua editável. Se não houver correspondência, fica vazia com aviso.
- Imagens: todos os endereços válidos de `pictures` do anúncio e do catálogo, sem duplicatas, incluindo as imagens associadas às variações. Não se montam URLs de imagens a partir de IDs.
- Variações: `variations`, com os atributos, custo, imagem e estoque realmente retornados para cada opção. Um anúncio sem variações pode preencher sua única oferta e os atributos conhecidos de cor, modelo ou tamanho.

Um catálogo pode agrupar vários vendedores e produtos filhos. O custo da oferta
em destaque é identificado com um aviso e não representa o preço de todos os
vendedores. Produtos filhos não são convertidos em combinações de cores ou
modelos sem consultar cada produto específico; o Admin recebe um aviso para usar
o link de cada opção. Se a oferta não puder ser consultada, os dados disponíveis
do catálogo são apresentados com avisos e sem estimar preço ou estoque.

Sem token, o importador aceita somente um `Product` JSON-LD identificado como o
produto solicitado, preços explícitos de `Offer` em BRL, suas imagens e imagens
da galeria `ui-pdp-image`. Não utiliza o primeiro número do HTML, parcelas,
preço mínimo de `AggregateOffer`, anúncios recomendados ou metadados genéricos
como substitutos de dados de produto. Essa alternativa pode fornecer menos
imagens, descrição ou variações do que a API; a limitação é exibida na prévia.

Links de verificação só permitem recuperar um destino `go` que seja uma URL
válida de produto do Mercado Livre brasileiro. A página de verificação não é
visitada. Redirecionamentos para login ou verificação são interrompidos antes da
consulta à tela; páginas de bloqueio e conteúdos com identidade diferente são
recusados. Os limites existentes de DNS público, redirecionamentos, tamanho de
HTML e tempo de consulta continuam em vigor. A API possui limite de 2 MB e seis
segundos por consulta, e seus redirecionamentos nunca recebem o token.

HTTP 401, 403, 404, 429, falhas de rede e dados inválidos produzem mensagens
específicas. Falhas de campos complementares, como descrição ou categoria,
preservam os dados de produto obtidos e geram avisos. Logs registram somente
tipo/código do erro; não incluem token nem corpo de erro da API.

## Revisão, custo e publicação

A prévia apenas preenche o formulário. Não cria produtos nem grava no banco.
Nome, descrição, marca, categoria, imagens, variantes e URL continuam editáveis.
Campos ausentes do novo produto não conservam marca, descrição ou imagens de
uma importação anterior do Mercado Livre.

O preço externo entra em `costPrice` e na referência da fonte. O preço de venda
da NOMA permanece pendente e em modo manual. Não é calculado pelo importador.
Ausência de preço externo permanece sinalizada, sem usar o preço de outra
variante. Estoque não informado mantém a variante inativa para revisão, com
disponibilidade desconhecida preservada e zero no campo de estoque do formulário;
isso não significa que a origem informou estoque zero.

O cadastro continua dependendo de **Criar produto** e a opção **Ativo** começa
desmarcada. A prévia preserva todas as imagens e variações retornadas; se superar
os limites atuais de 30 imagens ou 200 variantes, avisa para revisar a seleção.
Os limites do cadastro e o esquema do banco não foram alterados.

## Validação

Os testes em `tests/mercado-livre-import.test.ts` usam respostas sintéticas e não
dependem de credenciais reais. Cobrem API, identidade do produto, catálogo,
seleção de vendedor, custos por variante, galeria, campos ausentes, bloqueios,
redirecionamentos, isolamento de Mercado Pago e erros seguros do endpoint.

Execute `npm run test`, `npm run typecheck` e `npm run lint`.
A extração autenticada real ainda precisa ser validada com autorização própria
do Mercado Livre. Não executar migrações ou deploy para validar esta alteração.
