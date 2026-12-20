# API pública do catálogo NOMA

Implementação exclusivamente de leitura em `/api/catalog`. Mercado fixo `BR`, moeda `BRL`, valores monetários em reais (não centavos). Não depende de sessão ou token do aplicativo. Nenhuma alteração no NOMAPP, banco, esquema, autenticação, administração ou fluxos comerciais.

## Rotas

| Método e caminho | Resposta |
| --- | --- |
| `GET /api/catalog/products` | Produtos paginados para a grade |
| `GET /api/catalog/products/{slug}` | Detalhe pelo **slug da oferta**, já usado na URL pública do site |
| `GET /api/catalog/categories` | Categorias cadastradas com ofertas públicas BR e parâmetros suportados |
| `HEAD` nos mesmos caminhos | Implementado pelo Next a partir do GET, sujeito aos mesmos limites |
| `OPTIONS` nos mesmos caminhos | Métodos permitidos e CORS; não consulta o banco |

Métodos de escrita não são exportados: o Next retorna 405. A API usa o runtime Node.js. O proxy existente já permite `/api`; não foi alterado.

## Consulta da lista

| Parâmetro | Valores / limites |
| --- | --- |
| `market` | Opcional; somente `BR` |
| `selection` | `all` (padrão), `sofas`, `moveis`, `colchoes` |
| `category` | Opcional: `moveis` ou `colchoes`; não pode contradizer a seleção de categoria |
| `q` | Texto aparado; vazio ou 2–120 caracteres; sem controles, `%` ou `_` |
| `page` | Inteiro decimal de 1 a 200; padrão 1 |
| `pageSize` | Inteiro decimal de 1 a 60; padrão 24 |
| `sort` | `relevance` (padrão), `price-asc`, `price-desc`, `discount`, `rating`, `newest` |
| `available` | Literal `true` ou `false`; somente `true` exige oferta AVAILABLE e estoque positivo |
| `minPrice`, `maxPrice` | Decimais em reais, até duas casas, sem expoente; intervalo 0–9999999999.99; máximo positivo e maior ou igual ao mínimo |

Parâmetros desconhecidos, repetidos, limites excedidos, números inválidos e mercado diferente são rejeitados com 400. URL inteira limitada a 2048 caracteres. Detalhe e categorias aceitam apenas `market`. Slug: 1–180 caracteres, letras minúsculas ASCII, dígitos e hífens entre segmentos.

`sofas` reutiliza a seleção existente, incluindo Padova; não cria categoria. `relevance` usa destaque, popularidade, criação decrescente e ID crescente para desempatar. Demais ordenações mantêm os critérios do site e adicionam ID crescente.

**Semântica comercial preservada:** filtros/ordenação de preço, desconto e disponibilidade são aplicados à oferta persistida, como em `listProducts`. O preço/disponibilidade exibidos são resolvidos pela variante ativa padrão ou primeira ativa, como em `toPublicProduct`. Quando variante e oferta divergem, o preço exibido pode diferir do utilizado na ordenação/faixa. A API não recalcula nem atualiza preços da oferta para corrigir essa divergência. `available=false` desativa a restrição de estoque; não significa “somente indisponíveis”.

`totalPages` é no mínimo 1, inclusive sem produtos. Página válida além do total retorna lista vazia. O total informa toda a consulta, mas a navegação é limitada à página 200; refine filtros se necessário. Consultas de contagem e de página são separadas, portanto uma edição concorrente pode mudar o total entre leituras; não há snapshot entre páginas.

## Contrato

Exemplo JSON de uma **consulta vazia**, sem produtos ou preços fictícios:

```json
{
  "products": [],
  "page": 1,
  "pageSize": 24,
  "total": 0,
  "totalPages": 1
}
```

Os tipos abaixo descrevem os objetos JSON não vazios; todos os valores comerciais vêm do catálogo:

```ts
type Image = { url: string; alt: string | null };
type Availability = 'AVAILABLE' | 'OUT_OF_STOCK' | 'PREORDER' | 'UNKNOWN';
type ProductSummary = {
  id: string;          // ID da oferta
  productId: string;   // ID canônico
  slug: string;        // Identificador do endpoint de detalhe
  title: string;       // Nome público normalizado pelo catálogo
  market: 'BR';
  currency: 'BRL';
  sellingPrice: number;
  compareAtPrice: number | null;
  discountPercent: number | null;
  availability: Availability;
  inStock: boolean;    // AVAILABLE e estoque > 0; não é promessa de compra/frete
  image: Image | null;
  category: { id: string; slug: string; name: string | null };
};
type CatalogPage = {
  products: ProductSummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};
type ProductDetail = ProductSummary & {
  shortDescription: string | null;
  description: string | null;
  images: Image[];
  variants: Array<{
    id: string;
    label: string | null;
    salePrice: number;
    compareAtPrice: number | null;
    discountPercent: number | null;
    availability: Availability;
    inStock: boolean;
    imageUrl: string | null;
    isDefault: boolean;
  }>;
  colorMaterialOptions: Array<{
    id: string;
    name: string | null;
    colorHex: string | null;
    textureImageUrl: string | null;
  }>;
};
// GET /products/{slug}: { product: ProductDetail }
```

`sellingPrice` / `salePrice` já são o preço de venda vigente, incluindo promoção quando existente. `compareAtPrice` só é retornado quando finito e superior ao preço vigente. O desconto deriva desse par, sem reaproveitar porcentagem antiga isolada. Não existe preço promocional inventado ou conversão de moeda. Preço negativo/não finito, moeda incompatível ou disponibilidade inválida causam 503 genérico, nunca preço substituto.

Exemplo JSON de categorias quando não há produtos publicados:

```json
{
  "market": "BR",
  "currency": "BRL",
  "categories": [],
  "filters": {
    "selections": ["all", "sofas", "moveis", "colchoes"],
    "sorts": ["relevance", "price-asc", "price-desc", "discount", "rating", "newest"],
    "available": [true, false],
    "price": { "min": 0, "max": 9999999999.99 },
    "q": { "minLength": 2, "maxLength": 120 }
  },
  "pagination": { "defaultPageSize": 24, "maxPageSize": 60, "maxPage": 200 }
}
```

Cada categoria não vazia tem `{ id: string, slug: string, name: string | null }`. Os limites de preço são limites de validação, **não** mínimo/máximo comercial observado no estoque. Não são retornadas contagens internas de marcas ou fornecedores.

Exemplo JSON de detalhe inexistente ou não publicado, HTTP 404:

```json
{"error":{"code":"NOT_FOUND","message":"Produto não encontrado."}}
```

Outros códigos: `INVALID_QUERY` (400), `ORIGIN_NOT_ALLOWED` (403), `RATE_LIMITED` (429, com `Retry-After`) e `CATALOG_UNAVAILABLE` (503). Falha nunca é convertida em lista vazia. Erros do banco não são serializados nem registrados com SQL/dados de origem por esta API.

## Publicação, dados e imagens

- Reutiliza `publicWhere`, `listProducts`, `sofaProductMatch`, `getProductBySlug`, `toPublicProduct` e `composePublicProductImages`. As opções novas são optativas e exclusivas da API; consumidores existentes mantêm o comportamento.
- Oferta: `market=BR`, `active=true`, `sellingPrice!=null`, `availability!=REMOVED`. Produto: `active=true`, `archivedAt=null`. Não impõe `supplier.active` nem estoque positivo sem `available=true`.
- Variantes carregadas pelo catálogo são ativas. Variantes `REMOVED` não aparecem; se a variante resolvida do produto estiver `REMOVED`, a resposta falha fechada com 503, em vez de escolher outro preço silenciosamente.
- Relações limitadas: até 30 imagens de produto, 200 variantes por relação e 60 acabamentos. Variantes/acabamentos usam um registro sentinela adicional para detectar excesso e responder 503 sem alterar a variante padrão. A saída tem até 30 imagens. O campo JSON de imagens da oferta continua sendo uma coluna única do esquema existente.
- Projeção explícita: não retorna custos, margens, SKU, estoque numérico, fornecedor, dados administrativos, clientes, atributos genéricos, metadados, origem comercial, credenciais ou dados de integração. Rótulos públicos bastam para apresentar as variantes; atributos livres não cruzam a fronteira HTTP.
- Textos passam por limites e detecção conservadora de marcadores internos, contatos, credenciais e URLs. HTML/entidades são omitidos, não interpretados. Campos opcionais suspeitos viram `null`; título inválido provoca 503.
- **Limite da proteção de texto:** heurísticas não classificam todo segredo arbitrário escrito em um campo público. Não houve inspeção de conteúdo de produção. Antes de disponibilizar, revisar editorialmente descrições, nomes, rótulos e imagens; nomes privados ou informações pessoais sem marcador reconhecível precisam ser retirados na origem. Filtros conservadores podem omitir texto legítimo.
- Imagens: URLs HTTPS absolutas, sem credenciais, query string ou fragmento, apenas no Vercel Blob reconhecido pelo storage de produtos ou em origens aprovadas. Caminhos relativos usam a origem HTTPS configurada, nunca o Host da requisição; sem essa origem, são omitidos e o catálogo permanece disponível. Caminhos `/api`, `/admin`, `/private` e sprite legada são bloqueados. Sem imagem válida: `image:null`, sem foto substituta. URLs assinadas/parametrizadas precisam de uma URL pública estável revisada na origem. A API não baixa imagens nem segue redirecionamentos.

## Configuração e implantação pendentes

Nenhum arquivo de ambiente foi inspecionado manualmente, criado ou alterado. Na revisão foi identificado que o Vite podia carregar esses arquivos implicitamente; `envDir: false` foi adicionado ao Vitest para impedir isso nas execuções finais. Configurar no ambiente de implantação, fora desta entrega:

| Variável | Efeito |
| --- | --- |
| `NEXT_PUBLIC_SITE_URL` | Origem HTTPS pública do MG, sem caminho, query ou credenciais. Necessária para publicar caminhos relativos de imagem; ausente ou inválida, esses caminhos resultam em `image:null`. Já existe no projeto. |
| `CATALOG_IMAGE_ORIGINS` | Lista de origens HTTPS externas aprovadas, separadas por vírgula, sem curingas. Origem do MG e Vercel Blob reconhecido pelo storage de produtos já são permitidos. Ausente: outras imagens externas são omitidas. |
| `CATALOG_CORS_ORIGINS` | Origens HTTPS exatas de Expo Web aprovadas, separadas por vírgula. Ausente: apenas a origem do MG. Aplicativo nativo sem Origin não precisa de CORS. |
| `CATALOG_TRUST_PROXY` | Padrão desativado. Só definir `true` após garantir que o proxy remove/sobrescreve `X-Forwarded-For`, bloqueia acesso direto e fornece IP confiável no primeiro elemento. |

`Cache-Control: no-store` em sucesso e erro; sem cache compartilhado/stale nesta API para não reter despublicações ou preços antigos. Confirmar que CDN/reverse proxy respeita esse cabeçalho. O aplicativo deve buscar novamente ao atualizar a tela; conteúdo já em memória não pode ser revogado pelo servidor.

Rate limit reutiliza `checkRateLimit`, com namespace exclusivo: 60 requisições/minuto por bucket, 600/minuto totais por processo, máximo de 8 operações concorrentes. Sem proxy confiável, todos compartilham um bucket. O hash usa 4096 buckets fixos para limitar memória; colisões podem compartilhar quota. Limites locais reiniciam com o processo e não são globais entre réplicas. Para exposição em escala, aplicar quota/WAF na borda, observar latência e configurar timeouts na infraestrutura; não foram adicionadas dependências ou alterados pool/roles/configuração do banco. Busca e contagem ainda podem examinar muitos registros, apesar dos limites de retorno e concorrência.

CORS não é autenticação nem impede coleta por clientes não navegadores. Não há credenciais CORS. Escrita não existe nestas rotas. Nenhuma política de autenticação/autorização foi alterada. O modo de manutenção existente já libera APIs; não há exceção nova.

Após revisão e implantação autorizada separadamente, verificar com dados públicos aprovados: HTTPS/origens de imagem, CORS da origem real do Expo Web, listagem, detalhe, categorias, despublicação, erros e quotas. **Não houve deploy ou migração nesta entrega.** A validação HTTP local foi somente de leitura e confirmou os 22 produtos do catálogo configurado no workspace.

## Consumo futuro no NOMAPP

1. Configurar somente a URL pública HTTPS do MG e implementar o adaptador `CatalogSource` em etapa separada.
2. Fazer GET em `/api/catalog/products?market=BR&selection=all&page=1&pageSize=24`; enviar `q`, seleção e ordenação quando mudarem. Reiniciar página ao mudar filtros.
3. Validar resposta, `BR`, `BRL`, preços finitos não negativos e URLs HTTPS; usar `products`, `page` e `totalPages`. Os campos mínimos propostos em `NOMAPP/docs/CATALOGO.md` estão presentes.
4. Exibir `image:null` como imagem indisponível, preços diretamente em reais, e preservar PREORDER/OUT_OF_STOCK na apresentação. Obter detalhe com `/api/catalog/products/` + `encodeURIComponent(product.slug)`.
5. Usar `AbortController`, timeout e descarte de resposta antiga. Distinguir vazio (200) de erro, respeitar `Retry-After`, tratar 404 como item indisponível e limitar novas tentativas. Não enviar token administrativo nem cookies (`credentials: 'omit'`).

## Arquivos e validação

Modificados: `lib/catalog.ts` e `vitest.config.mts` (desativa carregamento automático de arquivos de ambiente nos testes).

Criados: `app/api/catalog/products/route.ts`, `app/api/catalog/products/[slug]/route.ts`, `app/api/catalog/categories/route.ts`, `lib/public-catalog/query.ts`, `lib/public-catalog/presentation.ts`, `lib/public-catalog/http.ts`, `tests/public-catalog.test.ts` e este documento.

Comandos de validação:

```sh
npm run typecheck
npm run lint
RUN_LIVE_PRODUCT_IMPORT=0 npm test
git diff --check
```

Os testes automatizados executam handlers e mapeadores reais com Prisma substituído por consultas sobre fixtures em memória, verificando os predicados de publicação também em relações. Não abrem conexão nem escrevem no banco. Isso não substitui um teste HTTP da implantação autorizada. O build não foi executado; a validação HTTP reutilizou o servidor Next local que já estava em execução. Nenhum arquivo de ambiente foi inspecionado.

Resultados finais (Node 20.19.5): TypeScript aprovado; lint aprovado sem avisos; 319 testes aprovados em 41 arquivos, incluindo 74 testes de catálogo público. Um arquivo/teste live de importação externa permaneceu desativado explicitamente. `git diff --check` aprovado. Nenhuma falha preexistente apareceu nos checks executados.
