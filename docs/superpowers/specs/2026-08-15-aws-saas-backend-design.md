# AWS SaaS バックエンド定番構成の学習環境（モノレポ / Terraform + TypeScript）

## Context

AWS における SaaS の「定番構成」を、Terraform で自分で組み立ててフロントエンド／バックエンドから繋ぐことで体系的に学ぶ。

**設計を支配する制約: 月 $10 の予算アラート。**

教科書どおりに常時起動すると、学習価値のほぼない「配管」だけで予算を大きく超える:

| 常時起動した場合 | 月額目安 |
|---|---|
| NAT Gateway ×1 | ~$35-40 |
| ALB | ~$18-22 |
| RDS db.t4g.micro | ~$12-15 |
| Fargate 0.25vCPU/0.5GB ×2 | ~$20-30 |
| DynamoDB / SQS / S3 / ECR / Secrets Manager / Cognito / **CloudFront** | ~$2 |

最終行は実質ゼロ（CloudFront は時間課金がなく、無料枠も大きい）。そこで **Terraform をサービス別ではなくライフサイクル別に分割し、高コスト層は触るときだけ apply して終わったら destroy する**。どの層が高コストか・どの層がステートフルかを意識してモジュール境界を切ること自体が学習成果になる。

想定コスト: 常時分 ~$2/月（シークレット2本 $0.80 + S3/ECR/CloudFront/DynamoDB 数十セント）+ 1セッション(4時間)あたり ~$0.6。月10セッションでも **$8 前後**。

### 確定済みの方針

- コスト方針: **セッション毎に destroy**
- ネットワーク: **private subnet + NAT Gateway**（教科書どおりの本番構成）
- 追加要素: ALB / ECR / CloudWatch Logs / IAM 2種ロール、Cognito、CI/CD (GitHub Actions + OIDC)
- **フロントエンド**を追加（S3 + CloudFront）
- **ユニットテスト**を構成に含める（AWS には繋がない方針）
- **モノレポ**（アプリ + インフラ）、ツールは **mise** でプロビジョニング、コマンドは **justfile** に集約
- **lint** は対象ごとにツールを分ける（Biome / TFLint / hadolint / actionlint / gitleaks）
- 独自ドメイン / Route53 / ACM は対象外（未所持）
- タスク管理: リポジトリ内ドキュメントのみ

---

## ツールチェーン（mise で固定）

`mise.toml` をリポジトリ直下に置き、必要なツールを全てここで固定する。

```toml
[tools]
node       = "24.19.0"   # LTS。`mise latest node@lts` の解決結果と一致
pnpm       = "latest"
terraform  = "1.15.8"
just       = "1.58.0"
tflint     = "latest"
awscli     = "latest"
hadolint   = "latest"    # Dockerfile lint
gitleaks   = "latest"    # シークレット検出（pre-commit）
actionlint = "latest"    # GitHub Actions workflow lint

[env]
AWS_PROFILE = "personal"
AWS_REGION  = "ap-northeast-1"
```

**このプロジェクトでは node を mise が持つ。nvm は関与させない。** 2つのバージョンマネージャが `node` を奪い合うのは、原因のわかりにくい壊れ方をする。

**PATH の落とし穴（M0 ゲート①・解決済み）**: justfile のレシピは非対話シェルで走るため、nvm のようなシェル関数ベースの管理では `node not found` になる。検証の結果、justfile 冒頭に以下を置くことで、非対話シェルからでも mise.toml が固定したツールを確実に解決できることを確認した:

```just
set shell := ["mise", "exec", "--", "sh", "-c"]
```

mise の shims を PATH に恒久的に追加する方式（ユーザーのシェル設定に依存する）は採らず、justfile 側で自己完結させている。

### 調査済みの一次情報（構造はここに合わせる）

- [AWS Prescriptive Guidance — Terraform コードベース構造](https://docs.aws.amazon.com/prescriptive-guidance/latest/terraform-aws-provider-best-practices/structure.html) — 標準ファイルセット、モジュール化の原則、命名規約、attachment リソース、default_tags
- [Terraform S3 backend](https://developer.hashicorp.com/terraform/language/backend/s3) — **`use_lockfile` が現行。`dynamodb_table` は deprecated で将来削除**（DynamoDB ロックテーブルは作らない）
- [Turborepo 公式 structure ガイド](https://github.com/vercel/turborepo/blob/main/skills/turborepo/references/best-practices/structure.md) — `apps/*` + `packages/*`、`@repo/` 名前空間、`packages/**` のようなネストしたワイルドカードは禁止、ルートタスクではなくパッケージタスクを使う
- [delvedor/fastify-example](https://github.com/delvedor/fastify-example)（Fastify メンテナ作）— `plugins/` + `routes/` の2トップレベル構成、ESM、async ハンドラ
- [Fastify Type Providers](https://fastify.dev/docs/latest/Reference/Type-Providers/) — 公式サポートは json-schema-to-ts / typebox / zod。**TypeBox を採用**
- [Node.js TypeScript サポート](https://nodejs.org/api/typescript.html) — 型除去は **v24.12.0 で Stable**（24.19.0 は対象）。`.ts` 拡張子必須、`enum`/デコレータ/パラメータプロパティ不可、`node_modules` 配下には適用されない

---

## 全体構成

```
                    ┌──────────── CloudFront (HTTPS, *.cloudfront.net) ────────────┐
   ブラウザ ──HTTPS──┤  default behavior  → S3 (React SPA)                          │
                    │  /api/*            → ALB → ECS Fargate (api)                 │
                    └──────────────────────────────────────────────────────────────┘
                                    │
   Cognito User Pool ──── JWT ──────┤
                                    │
              ECS Fargate (api)  ─┬─→ RDS PostgreSQL      (RDB)
              (private subnet)   ├─→ DynamoDB            (NoSQL)
                                 ├─→ S3                  (オブジェクト)
                                 ├─→ Secrets Manager     (DB 認証情報)
                                 └─→ SQS ──→ ECS Fargate (worker) ──→ DynamoDB
                                                  └─ 失敗時 ─→ DLQ
              NAT GW ←── private subnet からの outbound (ECR pull 等)
```

**CloudFront を2オリジンにするのが要**。ドメインを持っていなくても `*.cloudfront.net` の証明書で HTTPS になる。これで3つの問題が同時に解ける:

1. **mixed content** — HTTPS のページから HTTP の ALB は呼べない。CloudFront が HTTPS を終端し、CloudFront → ALB は HTTP でよい
2. **CORS** — フロントと API が同一オリジンになるので CORS 設定が要らない
3. **Cognito** — Cognito は localhost 以外では HTTPS を要求する

SPA ルーティングのため、CloudFront の `custom_error_response` で 403/404 を `/index.html` に返す。

**`/api/*` のビヘイビアは必ず「キャッシュしない・ヘッダを素通しする」設定にする。** CloudFront のデフォルトビヘイビアはヘッダをほぼ転送せず、レスポンスをキャッシュする。そのままだと **`Authorization` ヘッダが落ちて JWT が Fastify に届かず全部 401 になる**（しかもアプリのバグに見える）。マネージドポリシーで:

- キャッシュポリシー: `CachingDisabled`
- オリジンリクエストポリシー: `AllViewerExceptHostHeader`

（マネージドポリシーの ID は実装時に確認する。CloudFront を API の前に置くときの最頻出の失敗はこれ）

`POST /api/items` 1本で RDB / NoSQL / S3 / Secrets / キューの5つを同時に触り、worker が SQS を drain して DynamoDB のステータスを更新する。1リクエストの流れを追えば全要素が繋がる。

---

## モノレポ構成

```
.
├── mise.toml                 # ツールのバージョン固定
├── justfile                  # 全コマンドの入口。just --list が学習の索引
├── pnpm-workspace.yaml       # apps/* と packages/* のみ。infra/ は含めない
├── package.json              # ルート。devDependencies と turbo だけ
├── turbo.json                # build / test / lint / typecheck のタスクグラフ
├── biome.json                # lint + format（JS/TS 全体）
├── .pre-commit-config.yaml   # Biome / TFLint / hadolint / gitleaks
├── apps/
│   ├── api/                  # Fastify（ECS Fargate）
│   ├── worker/               # SQS コンシューマ（ECS Fargate）
│   └── web/                  # Vite + React SPA（S3 + CloudFront）
├── packages/
│   ├── contracts/            # TypeBox スキーマ + 型。api と web が共有。AWS 依存なし
│   ├── core/                 # AWS クライアント / Drizzle / キュー / ドメイン。サーバ専用
│   └── tsconfig/             # 共有 tsconfig（@repo/tsconfig。base / library / app の3種）
├── infra/                    # Terraform。pnpm ワークスペース外
│   ├── bootstrap/
│   ├── platform/
│   ├── edge/
│   ├── network/
│   ├── data/
│   └── app/
├── docs/
│   └── superpowers/specs/
└── .github/workflows/
```

- パッケージ名は `@repo/` 名前空間（Turborepo 公式の推奨）
- `pnpm-workspace.yaml` は `apps/*` と `packages/*` のみ。ネストしたワイルドカード（`packages/**`）は公式に禁止されている
- **`infra/` はワークスペースに入れない**。Turborepo の公式ドキュメントは非 JS ディレクトリについて言及していないので、単にリポジトリ直下に同居させ、pnpm/turbo の管理外に置く
- ルートタスクは使わず、各パッケージの `package.json` にタスクを定義して `turbo run` で束ねる（公式の明示的な推奨）
- 共有 tsconfig は当初「ルート直下の `tsconfig.base.json`」を想定したが、実装時に **`packages/tsconfig` パッケージ（`@repo/tsconfig`）に一本化**した。`extends` の相対パスは宣言元の設定ファイルを基準に解決されるため、`rootDir`/`outDir` は各パッケージの `tsconfig.json` 側で指定する（共有ファイル側に書くと解決基準がずれてビルドが壊れる、と M0 で実際に踏んだ）

### パッケージの境界

| パッケージ | 何を持つ | 誰が使う | 依存してよいもの |
|---|---|---|---|
| `@repo/contracts` | TypeBox スキーマ、そこから推論した型 | api / web / worker | なし（isomorphic） |
| `@repo/core` | AWS SDK クライアント、Drizzle スキーマ + client、SQS 送受信、ドメインロジック | api / worker | `@repo/contracts` |
| `apps/api` | Fastify の `plugins/` + `routes/` | — | 上記2つ |
| `apps/worker` | SQS ポーリングループ | — | 上記2つ |
| `apps/web` | React SPA | — | `@repo/contracts` のみ |

`@repo/contracts` を分けている理由が monorepo の主目的。API のリクエスト／レスポンス定義が1箇所にあり、変更すると**フロントとバックの型が同時に壊れる**（＝ CI が気づく）。

### ビルド戦略（M0 で検証・確定）

- **`packages/*` は tsc でコンパイルする**（`dist/` を出力し、`exports` は `dist` を指す）。モノレポの標準パターンで、Node の「`node_modules` 配下の TS は型除去しない」制約を確実に回避できる
- **`apps/api` / `apps/worker` は自分のソースを型除去でそのまま実行**（`node --watch src/main.ts`）
- **したがって tsconfig は一枚岩にできない。** `@repo/tsconfig` に3種類の設定を用意し、`noEmit` はパッケージ側で選ぶ:

| | `noEmit` | 出力 | 役割 |
|---|---|---|---|
| `packages/*`（`@repo/tsconfig/library.json`） | `false` | `outDir: "dist"`、`declaration: true` | 実際にコンパイルする。`rewriteRelativeImportExtensions` が `./x.ts` → `./x.js` を書き換えるので必須 |
| `apps/api` / `apps/worker`（`@repo/tsconfig/app.json`） | `true` | なし | 型チェック専用。実行時は Node が型を落とす |
| `apps/web`（`@repo/tsconfig/app.json`） | `true` | なし | 型チェック専用。ビルドは Vite |

**M0 のゲート②（検証済み・フォールバック不要）**: Node 24.19 が `apps/api/src/main.ts` を実行するとき、pnpm の symlink 経由で `@repo/core` の `dist` を解決できるかを実機で確認した。`packages/contracts` → `packages/core` の順にビルドしたのち `node src/main.ts` を直接実行し、`/healthz` が `@repo/core` 経由の値を含めて正常応答することを確認済み。フォールバック（apps も tsc ビルド）は不要だった。

### Docker（`turbo prune` 必須）

pnpm ワークスペースをそのまま `COPY` すると、lockfile とワークスペースリンクが壊れる。`turbo prune --docker` で剪定した lockfile とスパースなワークスペースを生成してからビルドする。これが今回 Turborepo を入れる実利的な理由。

**api と worker は1つのイメージにまとめ、`CMD` で切り替える**（意図的な簡略化）。両者は `@repo/core` を共有しており、prune もビルドも ECR リポジトリも1つで済む。

---

## Terraform のレイヤー分割（ライフサイクル別）

AWS Prescriptive Guidance の標準構成は「1つの root module + `envs/*/terraform.tfvars`」だが、これは dev/stg/prod を分ける前提の話。今回は環境が `dev` 単一で、**軸はコストとライフサイクル**なので root module 自体を6つに分ける（＝ tfstate も6つ）。標準構成のファイル粒度は各層にそのまま適用する。

| 層（root module） | 中身 | ライフサイクル | コスト |
|---|---|---|---|
| `infra/bootstrap/` | tfstate 用 S3 バケット | 一度だけ。local state を commit | ~$0 |
| `infra/platform/` | アプリ用 S3, DynamoDB, SQS+DLQ, ECR, アプリ用シークレット, Cognito, GitHub OIDC provider, CI/CD 用ロール（`github_publish` / `github_deploy_api`）, KMS キー（`app` 1 本。M10） | **常時起動** | ~$1/月（M10 で KMS キー分 +$1/月。ローテーションで 1 年後 +$2、2 年後以降 +$3） |
| `infra/edge/` | フロント配信用 S3, **CloudFront（2オリジン）**, CI/CD 用ロール（`github_deploy_web`） | **常時起動** | ~$0（時間課金なし） |
| `infra/network/` | VPC, public/private subnet ×2AZ, IGW, NAT GW, route table, SG | セッション毎 | NAT $0.062/h + EIP $0.005/h |
| `infra/data/` | RDS PostgreSQL, subnet group, parameter group, DB 認証情報のシークレット, SSM 踏み台用 EC2/IAM ロール | セッション毎・**ステートフル**（RDS のみ。踏み台 EC2 はステートレス） | ~$0.02/h（RDS）+ 踏み台 t4g.nano 分（僅少） |
| `infra/app/` | ALB, ECS cluster, task definition, service ×2, CloudWatch Logs, IAM task role / task execution role | セッション毎 | ALB $0.024/h + Fargate |

各層のディレクトリ（`data.tf` は必要になった時点で追加）:

```
infra/<layer>/
├── main.tf          # リソース本体（1種類のリソースにまとまる小さな層）
│                     # 複数種類のリソースを持つ層は main.tf を置かず、
│                     # リソース種別ごとのファイル（s3.tf, dynamodb.tf, ecr.tf 等）に分割する
├── variables.tf
├── outputs.tf       # 他層が参照する値。ARN / ID / エンドポイントのみ
├── providers.tf     # terraform block (backend含む) + provider block
├── versions.tf      # required_providers
└── README.md        # この層が何を作るか、他層との依存
```

`infra/bootstrap/` は単一リソース種別（S3）のみなので `main.tf` にまとめて実装済み（`aws_s3_bucket` + versioning + SSE-S3 + public access block + ownership controls、`prevent_destroy = true`）。`infra/platform/` は S3/DynamoDB/SQS/ECR/Secrets Manager と複数種別を持つため、最初からリソース種別ごとのファイルに分割して実装済み（`main.tf` は存在しない）。AWS provider は `~> 6.0` を採用（実装時点の最新メジャー）。

### なぜ CloudFront を「常時起動」層に置くか

CloudFront を `app/` 層（セッション毎）に置きたくなるが、**それは2つの理由で破綻する**:

1. **Cognito のコールバック URL がフロントのオリジンと一致している必要がある。** distribution を毎回作り直すと `*.cloudfront.net` のドメインが変わり、常時起動の `platform/` にある Cognito アプリクライアントの callback/logout URL を毎セッション書き換えるはめになる（※M6 で認証方式を直接ログイン〔USER_PASSWORD_AUTH〕に決めたため、実際にはコールバック URL を使わない。この理由は M7 実装時点で実質的に消え、理由 2 だけが根拠として残る）
2. **CloudFront の destroy は遅い。** Terraform は distribution を disable → 伝播待ち → 削除、と進むので `just down` の所要時間を支配する。しかも時間課金がないので消す金銭的な意味がない

**ALB オリジンの扱い（ここが設計の肝）**: ALB の DNS 名はセッション毎に変わる。そこで `edge/` 層に `var.alb_dns_name`（デフォルト空文字）を持たせ、`/api/*` のオリジンとキャッシュビヘイビアを `dynamic` ブロックで包み、**空でないときだけ生成される**ようにする。`just up` は `app/` の apply 後に `edge/` を「その ALB DNS 名を渡して再 apply」する。これは distribution の **更新**（数十秒〜数分）であって作成／削除ではないので速い。

ここで `terraform_remote_state` を使わないのは意図的。destroy 済みの層に対して空の output を返してわかりにくく落ちる、という問題を別途抱えているため（下記）。

**`just down` は `app/` を destroy する前に `edge/` を空の `alb_dns_name` で再 apply する。** そうしないと distribution が死んだ DNS 名を指したまま残り、次のセッションで `edge/` を再 apply するまで `/api/*` が 502 を返す。

**常時起動層どうしの apply 順は `platform/` → `edge/`。** 当初は Cognito（`platform/`）のコールバック URL に CloudFront ドメイン（`edge/`）が要るため `edge/` → `platform/` と想定していたが、上記のとおりコールバック URL は使わない。M8 で `edge/` の `github_deploy_web` ロールが `platform/` の GitHub OIDC provider を data source（URL 指定）で参照するため、逆に **`platform/` が先** になる。

### layer 間の配線

- 下位層の値は `terraform_remote_state` data source で読む（例: `app/` が `network/` の subnet ID と `data/` の RDS エンドポイントを読む）。この配線自体が学習ポイント
- 出力してよいのは ARN / ID / エンドポイントのみ。**DB パスワードなどの秘匿値は outputs に出さない**（`data/` の tfstate 内に留める）
- `terraform_remote_state` は **destroy 済みの層に対して空の output を返し、`plan` がわかりにくいエラーで落ちる**。`just up` は必ず network → data → app → edge の順で、途中を飛ばさない

### backend（S3 のみ、DynamoDB ロックテーブルは使わない）

- 全層が同一の tfstate バケット（`bootstrap/` で作成）を共有し、`key` だけ層ごとに変える（`platform/terraform.tfstate` など）
- ロックは `use_lockfile = true`（S3 ネイティブロック）。`dynamodb_table` は現在 deprecated で将来削除予定のため使わない

### providers.tf / versions.tf の重複について

6層それぞれに持たせる（symlink 等で共有しない）。内容はほぼ同一で重複するが、**各層が単独で `plan` できることを優先**する。共有すると層間に暗黙の依存が生まれ、「なぜこの層だけ apply できないのか」が調べにくくなる。

### その他（AWS 公式ガイド由来）

- 共通 `modules/` は作らない。単一リソースのラップは公式ガイドでも非推奨（"don't wrap single resources"）
- provider の `default_tags` で `Project` / `ManagedBy` / `Layer` を全リソースに付与
- workspace は使わない。環境は `dev` 単一
- SG ルールは `aws_security_group` の `ingress`/`egress` ブロックに埋め込まず、`aws_vpc_security_group_ingress_rule` / `..._egress_rule` として1リソース＝1ルールで書く（attachment resource パターン）
- 命名は snake_case、単数形、リソースタイプ名を名前に繰り返さない。用途がわかる名前をつける（例: `tfstate`, `app`, `items`, `items_dlq`）。`this`/`main` は使わない — その種類で唯一のリソースでも、後から読んだときに何を指すか一目でわかることを優先する
- アカウント ID をファイルに直書きしない。`data "aws_caller_identity" "current"` を使う
- TFLint は `infra/.tflint.hcl` で `terraform` プリセットに加え `tflint-ruleset-aws` を有効化し、AWS 固有のベストプラクティス違反を拾う

---

## シークレットと destroy 運用

### シークレットは2本に分ける

- **アプリ用シークレット**（外部 API キー相当）→ `platform/` 層。常時存在し、M1 の時点で Secrets Manager を学べる
- **DB 認証情報** → `data/` 層。RDS と生死をともにする

実際の SaaS でもこの2種類は寿命が違う。$0.40/月 × 2本。

### DB 認証情報に `manage_master_user_password` を使わない理由

RDS の `manage_master_user_password = true` は近年の定番だが、**この構成では採らない**。RDS が所有するシークレットは Terraform のリソースとして持てないため recovery window を制御できず、`just down` のたびに削除待ちのシークレットが $0.40/月ずつ残り続けるおそれがある。月10セッションなら $4/月 — 予算の4割が「消したつもりのもの」で消える。

代わりに `random_password` + `aws_secretsmanager_secret`（`recovery_window_in_days = 0`）を `data/` 層に置き、`aws_db_instance.password` に渡す。destroy で確実に消えるので状態が決定的になる。`manage_master_user_password` との違いは M3 のドキュメントに記録して比較材料として残す。

### destroy 運用で必ず踏む罠

1. **Secrets Manager の recovery window** — デフォルトで削除後7日間残り、同名で再作成できない。`recovery_window_in_days = 0` を明示
2. **Elastic IP の取り残し** — 未アタッチでも $0.005/h = $3.60/月。予算が静かに溶ける最大の経路。`just leaks` で毎回確認する
3. **RDS のデータは destroy で消える** — 学習用途なので受け入れる。`skip_final_snapshot = true` / `deletion_protection = false` を明示し、スキーマは Drizzle の migration、初期データは seed で毎回流し直す
4. **ECR は platform 層** — destroy してもイメージを残すため。ただし `publish-image` が main の全コミットでイメージを push するので、**lifecycle policy で「最新10個だけ残す」を必ず入れる**。1イメージ 200〜300MB × $0.10/GB月なので、数十個溜まると $10 予算の無視できない割合になる（衛生の話ではなく予算の話）
5. **S3 バケットの `force_destroy`** — 層ごとに扱いを明示（フロント配信用バケットは常時起動層なので destroy しない）
6. **KMS キーは即時削除できない（M10）** — 削除は最低 7 日の待機になり、その間は同じ alias を取り直せない。だから鍵はセッション毎の層に置かず `platform/` に常設する。platform を destroy すると、その鍵で暗号化した S3 オブジェクトや `note` 列が読めなくなる点にも注意

---

## justfile — コマンド集約と「あとから復習できる索引」

狙いは単なるショートカットではなく、**`just --list` がそのまま学習の索引になる**こと。M0 で実装・検証済み:

- **全レシピに doc コメントを付ける**（`just --list` に出るのはこのコメント）
- **`[group('...')]` でグループ分け** — `just --list` がグループ見出し付きで出る
- **`[confirm]` を破壊的レシピに**（`down`）
- **レシピ本体には実際の `terraform` / `aws` / `pnpm` コマンドをそのまま書く**。シェルスクリプトに逃がさない。「何が実行されたか」を後から読めることが目的
- 検証用の `aws` コマンドも README のコードブロックではなく**名前付きレシピ**にする

**`[group(...)]` は表示専用の属性で、名前空間は作らない。** `just` で `::` を使えるのは `mod` によるモジュール分割のときだけ。モジュールは justfile がファイル分割されて「実際のコマンドを1枚で読める」利点が薄れるので、**グループ + フラットなレシピ名**にした。

実装済みのグループ構成:

| group | レシピ | 内容 |
|---|---|---|
| `session` | `up` / `down` / `status` | 層をまたぐ apply / destroy のオーケストレーション |
| `tf` | `tf-plan <layer>` / `tf-apply <layer>` / `tf-fmt` / `tf-validate` / `tf-lint` | 層を引数に取る Terraform 操作 |
| `dev` | `dev-api` / `dev-worker` / `dev-web` / `dev-all` | ローカル開発サーバ |
| `check` | `typecheck` / `lint` / `test` / `test-watch` | turbo 経由の品質チェック（`lint` は Biome + `tf-lint` + hadolint + actionlint を束ねる） |
| `db` | `db-generate` / `db-migrate` / `db-seed` / `db-psql` | Drizzle と DB 接続 |
| `docker` | `image-build` / `image-push` | `turbo prune` → build → ECR push |
| `cost` | `cost-report` / `leaks` | コスト実績と消し残しリソースの検出 |
| `ci` | `gh-vars` / `gh-subject-prefix` | `terraform output` の値を GitHub Actions の Variables に登録する / OIDC の `sub` の接頭辞を表示する（M8） |

`set dotenv-load` は使わない（`.env` を作らない方針）。環境変数は `mise.toml` の `[env]` で与える。

**`just leaks` が最重要レシピ。** `just down` の後に必ず走らせる:

```just
# 消し残しリソースを検出する（down の後に必ず実行）
[group('cost')]
leaks:
    aws ec2 describe-nat-gateways --filter Name=state,Values=available
    aws ec2 describe-addresses
    aws elbv2 describe-load-balancers
    aws rds describe-db-instances
    aws secretsmanager list-secrets --include-planned-deletion
```

---

## アプリ

### `apps/api`（Fastify）

Fastify コミュニティの標準は `plugins/` + `routes/` の2トップレベル構成（[fastify-example](https://github.com/delvedor/fastify-example)）。共有ロジックは `@repo/core` に出してあるので、api 側にはこの2つだけが残る。

```
apps/api/src/
├── plugins/
│   ├── deps.ts       # @repo/core のクライアントを decorate して注入
│   └── auth.ts       # Cognito JWT 検証（M5）
├── routes/
│   ├── health.ts
│   └── items.ts
├── server.ts         # Fastify インスタンス組み立て（テストから直接呼べる）
└── main.ts           # listen するだけ
```

M0 時点では `routes/health.ts` と `server.ts` / `main.ts` のみ実装済み（`/healthz` が `@repo/core` の関数を呼んで応答することを確認）。`plugins/`・`items.ts` は M1 以降で追加する。

- `GET /healthz` — ALB ヘルスチェック用（認証不要）
- `POST /api/items` — RDS insert → DynamoDB put → S3 保存 → SQS enqueue
- `GET /api/items/:id` — RDS から取得
- **スキーマは `@repo/contracts` の TypeBox 定義を使う**（`@fastify/type-provider-typebox`）。JSON Schema がそのまま Fastify のバリデーションとレスポンスシリアライズに使われ、同時に TS の型も推論される（コード生成なし）
- ログは pino の JSON をそのまま stdout へ。CloudWatch Logs 側で構造化ログとして扱える
- `host: '0.0.0.0'` で listen（localhost 固定だと ALB のヘルスチェックが通らない定番の罠）
- **`server.ts` と `main.ts` を分ける**のはテストのため。テストは `server.ts` を import して `app.inject()` で HTTP レイヤを実際のポートなしに叩ける
- プラグイン／ルートは `@fastify/autoload` を使わず**明示的に `register`**
- `plugins/` は `fastify-plugin` でラップしてカプセル化を解除、`routes/` はラップせずカプセル化境界を効かせる

### `apps/worker`

- `@repo/core` の SQS クライアントで long polling → 処理 → DynamoDB のステータス更新 → メッセージ削除
- 失敗時は可視性タイムアウト経由で再試行、規定回数超で DLQ
- SIGTERM で処理中のメッセージを終えてから終了（ECS のタスク停止に対応）

### `apps/web`（Vite + React SPA）

- Vite + React + TypeScript。データ取得は TanStack Query
- `@repo/contracts` の型を使って API を呼ぶ。スキーマが変わればここが型エラーになる
- 認証は Cognito（`aws-amplify/auth` もしくは `oidc-client-ts`）。M5 で追加
- ビルド成果物を `edge/` 層の S3 バケットに同期し、CloudFront のキャッシュを invalidate する
- **ローカル開発では Vite の dev server proxy で `/api` を「ローカルで動かしている `apps/api`」に転送する。** ALB ではなくローカルの api に向けるのが要点で、これなら `network/`〜`app/` を apply していない（＝課金セッションを開いていない）状態でもフロントを進められる。CloudFront 経由の確認は M7 で行う

### Node の型除去に伴う制約

- 相対 import には **`.ts` 拡張子を必ず書く**（`import { x } from './lib/aws.ts'`）
- `enum` / パラメータプロパティ / 実行時 `namespace` / デコレータは使えない
- `tsconfig` は Node 公式推奨の `noEmit` / `module: nodenext` / `erasableSyntaxOnly` / `verbatimModuleSyntax` / `rewriteRelativeImportExtensions`。`erasableSyntaxOnly` があれば使えない構文を tsc が弾く
- Node は `tsconfig.json` を読まないので **`paths` エイリアスは使えない**。パッケージ間はワークスペース参照、パッケージ内は相対パス
- Drizzle も TypeBox も上記制約に抵触しない（デコレータを使わない）
- **この制約は `apps/api` / `apps/worker` の実行時のみ。** `apps/web` は Vite が、テストは Vitest が TS を処理するので影響しない

### 認証情報の扱い（全層共通）

- AWS 認証は SDK v3 のデフォルト探索に任せる。クライアント生成時に認証情報を渡さない（`new S3Client({})`）。ローカルは SSO、Fargate は task role、CI は OIDC
- DB パスワードは `random_password` で生成して Secrets Manager に格納し、アプリは実行時に取得する。**Terraform の変数にもファイルにも実値を置かない**（tfstate には入るので、state バケットは暗号化・非公開・バージョニング有効にする）

---

## テスト

**Vitest** を全パッケージ共通で使う（monorepo のワークスペース対応が第一級、ESM/TS ネイティブ、Vite と同じ変換パイプラインを frontend と共有できる）。`turbo run test` で束ねる。M0 時点で `@repo/contracts` / `@repo/core` / `apps/api` にテストを実装済み、全て green。

| 対象 | 何をテストするか | AWS への依存 |
|---|---|---|
| `@repo/contracts` | スキーマのバリデーション（不正な入力を弾くか） | なし |
| `@repo/core` | ドメインロジック。AWS クライアントはインターフェース越しにモック | なし |
| `apps/api` | `app.inject()` でルートを HTTP レベルで検証。`@repo/core` はモック | なし |
| `apps/worker` | メッセージハンドラの単体テスト | なし |
| `apps/web` | コンポーネントテスト（Vitest + Testing Library、環境は jsdom） | なし |

**方針: ユニットテストは AWS に一切繋がない。** 実 AWS に繋ぐ確認は各マイルストーンの受け入れ条件（下記「検証方法」）で手動で行う。これは学習プロジェクトで LocalStack 等を導入するとそちらの学習コストが乗るため、意図的にスコープ外にしている。

---

## Lint — 対象ごとにツールを分け、pre-commit と CI の両方で回す

このリポジトリは TypeScript / Terraform / Dockerfile / GitHub Actions workflow の4種類の構文を持つ。**1つの lint ツールで全部は見られない**ので、対象ごとに標準的なものを当てる。

| 対象 | ツール | 検出するもの |
|---|---|---|
| TypeScript / JavaScript | **Biome** | 未使用変数、import順、フォーマット崩れ |
| Terraform | **TFLint**（`terraform` + `tflint-ruleset-aws`） | AWS プロバイダ固有のベストプラクティス違反（`terraform validate` は構文のみ、TFLint は意味的なチェック） |
| Dockerfile | **hadolint** | Dockerfile のベストプラクティス違反。内部で shellcheck も走るので `RUN` 内のシェルの問題も拾う |
| GitHub Actions workflow | **actionlint** | `ci.yml` / `publish-image.yml` / `deploy-web.yml` / `deploy-api.yml` の構文・型ミス |
| シークレット（全体） | **gitleaks** | API キーやパスワードのコミット誤り。pre-commit フックで実行し、コミット自体をブロックする |

**gitleaks は pre-commit 専用、他の4つは pre-commit + CI の両方**で走らせる。理由: シークレットの検出は「そもそもコミットさせない」ことに価値があるので pre-commit の役割。それ以外は pre-commit をスキップした push や PR でも CI が最終防波堤として拾う必要がある。`actionlint` は `.github/workflows/` を編集しないコミットでも毎回走らせる意味が薄いので pre-commit には含めず **CI 専用**にした。

justfile の `check` グループにある `lint` レシピが4種類（Biome / TFLint / hadolint / actionlint）を束ね、`tf` グループの `tf-lint` を内部で呼ぶ。CI (`ci.yml`) は lint についてはこの `just lint` 一発で全部回す。Biome は turbo 経由ではなくルートで `biome ci .` を直接呼ぶ（各パッケージに `lint` スクリプトが無く、`turbo run lint` は 0 タスクで終わって Biome が走らないため）。

M0 時点で Biome / TFLint は実装・検証済み（`biome check` clean、`tflint --recursive` clean）。hadolint / actionlint / gitleaks は対象ファイル（Dockerfile / workflow）がまだ無いため、mise でのインストールと `.pre-commit-config.yaml` への配線のみ完了。

---

## CI/CD — 責務を分け、依存するインフラのライフサイクルに揃える

一般的なチュートリアルをそのまま真似すると壊れる。「push したら ECS にデプロイ」は **ECS サービスが常時存在する前提**で書かれているが、この構成では `app/` 層はセッション後に destroy 済み。何もない状態に `update-service` すると毎回失敗する。

そこで CI（検証）と CD（成果物の発行・反映）を別の workflow に分け、CD はさらに「何に依存するか」で分ける。**CI/CD の粒度がインフラのライフサイクルに従う**のが、この構成ならではの学び。

| workflow | 責務 | トリガー | AWS | 依存する層 | assume するロール |
|---|---|---|---|---|---|
| `ci.yml` | **検証のみ**。`just typecheck` / `test` / `lint`（Biome + TFLint + hadolint + actionlint）、`terraform fmt -check` / `validate`、`docker build`（push しない） | 全ブランチの `push`（**tag は除く**: `branches: ['**']`） | **触らない**（認証情報なし。`permissions: contents: read`） | なし | なし |
| `publish-image.yml` | `turbo prune` → Docker ビルド → **commit SHA タグ**で ECR に発行 | main の CI 成功後（`workflow_run`） | ECR | `platform/`（常時） | `github_publish` |
| `deploy-web.yml` | `apps/web` をビルド → S3 に同期 → CloudFront invalidate | main の CI 成功後（`workflow_run`） | S3 / CloudFront | `edge/`（常時） | `github_deploy_web` |
| `deploy-api.yml` | 発行済みイメージを ECS の api / worker に反映 | `workflow_dispatch`（手動） | ECS | `app/`（セッション毎） | `github_deploy_api` |

**ランナー**: `ci.yml` と `publish-image.yml` は `ubuntu-24.04-arm`、`deploy-web.yml` と `deploy-api.yml` は `ubuntu-latest`。ECS タスクが ARM64（`infra/app/ecs.tf`）なので、CI の `docker build` も発行も arm ランナーで行う（x86 ランナーで発行すると amd64 イメージになり、Fargate で `exec format error` になる）。public リポジトリは arm ランナーが無料。private にする場合は QEMU + buildx（遅い）か、タスク定義を X86_64 に変えて対処する。deploy-web / deploy-api はアーキテクチャに依存しない。

### 責務の境界

- **CI は AWS に一切触らない。** 認証情報が要らないので、どのブランチでもいつでも走らせられる。CI が緑であることが CD の起点になる
- **CD は main の CI 成功後にだけ動く。** `workflow_run`（`branches: [main]`、`conclusion == success` を確認）で連鎖させ、`actions/checkout` には `workflow_run.head_sha` を渡す。`workflow_run` は default ブランチの workflow 定義で動くので、main 以外の未レビューのコードが権限付きで走ることはない
- **`ci.yml` は tag の push では動かさない**（`on.push.branches: ['**']`）。tag の push では `workflow_run.head_branch` が tag 名になるため、`main` という名前の tag を未レビューの commit に push されると、CI が通った後に `workflow_run` の `branches: [main]` をすり抜けて OIDC ロールに到達できてしまう。多層防御として、`publish-image` / `deploy-web` のジョブには `workflow_run.event == 'push'` と `workflow_run.head_repository.full_name == github.repository`（push で起動した、このリポジトリ自身の CI だけ）の `if:` も付ける
- **「イメージの発行」と「ECS への反映」は別の関心事。** `publish-image` は `platform/`（常時存在）だけに依存するので自動でよい。`deploy-api` は「発行済みの SHA を選んで反映する」だけなので、ロールバックも同じ操作になる
- **`deploy-web` を自動にできるのは `edge/` が常時起動層だから。** `workflow_run` には `paths` フィルタがなく、main の CI が通るたびに走る。同期は差分だけ、invalidate は `/*` の 1 パスなので実害は小さく、冪等
- **トレードオフ**: フィーチャーブランチではイメージが作られない（未マージのブランチを ECS に載せて試すことはできない）。ECR の lifecycle（最新 10 個）が main のイメージだけを数えるので、こちらは利点でもある

### publish-image

- **イメージタグに `latest` を使わない。** commit SHA（`git rev-parse --short=7 HEAD`）でタグ付けし、どの SHA が動いているか特定できる／ロールバックできる状態にする。`--short` の桁数は shallow clone とローカルで揺れうるので、**`=7` で固定**し、ローカルの `just image-push` も同じ式に揃える
- イメージは `docker build --platform linux/arm64`（`just image-build`）で作る。ECS タスクが ARM64 なので、ホストのアーキテクチャによらず arm64 にそろえる。発行は arm ランナー（`ubuntu-24.04-arm`）でネイティブにビルドする
- ECR は `IMMUTABLE` なので、同じ SHA を再 push すると落ちる。push 前に `aws ecr describe-images` で既存タグを確認し、あればスキップする（冪等）
- 二度ビルド（CI の `docker build` と publish）になるのは許容する。CI の役割は「壊れた変更を main に入れない」こと

### deploy-api

- 入力は `image_tag`（省略時は起動した ref の HEAD の 7 桁 SHA）
- 最初のステップで **main から起動されていること**を確認する。OIDC ロールの信頼ポリシーが `refs/heads/main` のみなので、他の ref から起動すると AssumeRole で分かりにくく失敗する。それを「main から実行してください」と分かるエラーにする
- 最初に **ECR にそのタグが存在するか**と **ECS サービスが ACTIVE か**を確認し、`app/` が無ければ「`just up` が先」と分かるメッセージで落とす
- **api と worker はイメージを共用するので両方を更新する**（`strategy.matrix` で並列）。各サービスで `aws ecs describe-task-definition`（現行定義を取得）→ `aws-actions/amazon-ecs-render-task-definition`（イメージだけ差し替え）→ `aws-actions/amazon-ecs-deploy-task-definition`（`wait-for-service-stability: true`）
- タスク定義は Terraform が所有しているため、新リビジョンを登録すると state とずれる。`infra/app/ecs.tf` の両 `aws_ecs_service` に **`lifecycle { ignore_changes = [task_definition] }`** を足す。`just up` は `image_tag` を明示して apply するので影響しない

### 認証（GitHub OIDC）

アクセスキーは GitHub Secrets に置かない（`aws-actions/configure-aws-credentials`、`permissions: id-token: write`）。**ロールは workflow ごとに 3 本に分け、置く層は各リソースのライフサイクルに合わせる。**

| リソース | 置く層 | 理由 |
|---|---|---|
| GitHub OIDC provider | `platform/` | アカウントに 1 つだけ作れる共有物。作成前に `aws iam list-open-id-connect-providers` で既存を確認する |
| `github_publish` | `platform/` | ECR push だけで、対象の ECR が `platform/` にある |
| `github_deploy_api` | `platform/` | `app/` は毎回 destroy されるので、ロールは常時起動層に置く必要がある |
| `github_deploy_web` | `edge/` | 権限の対象（S3 と CloudFront）が `edge/` にある。provider は `data.aws_iam_openid_connect_provider`（URL 指定）で引き、`terraform_remote_state` は増やさない |

**3 ロールとも信頼ポリシーの `sub` は `${sub_claim_prefix}:ref:refs/heads/main` のみ。** CI が AWS に触らないので、全ブランチに広げる必要がない。`sub_claim_prefix` は不変サブジェクトのリポジトリなら `repo:<owner>@<owner_id>/<repo>@<repo_id>`。Terraform では `var.github_subject_prefix`（デフォルト無し）で受ける。

**実機で判明: 不変サブジェクト。** リポジトリの OIDC 設定が `use_immutable_subject: true`（GitHub の新しい既定値）だと、`sub` は `repo:<owner>@<owner_id>/<repo>@<repo_id>:ref:refs/heads/main` になる。旧形式（`repo:<owner>/<repo>:...`）の条件では assume が `Not authorized to perform sts:AssumeRoleWithWebIdentity` で拒否された。ID で固定することで、リネームや同名での作り直しによる乗っ取りも防げる。値は `just gh-subject-prefix`（`GET /repos/{owner}/{repo}/actions/oidc/customization/sub` の `sub_claim_prefix`）で取得する。毎回の `just` 起動で API を叩かないよう、git 管理外の `.mise.local.toml` に `TF_VAR_github_subject_prefix` として置く（`just` は `mise exec --` 経由なので自動で環境変数に入る）。

| ロール | 権限 |
|---|---|
| `github_publish` | ECR の push 系（`GetAuthorizationToken` は `*`、それ以外は対象リポジトリの ARN）と `DescribeImages` |
| `github_deploy_web` | 対象バケットへの `s3:PutObject` / `DeleteObject` / `ListBucket`、対象 distribution への `cloudfront:CreateInvalidation` |
| `github_deploy_api` | `ecr:DescribeImages`、`ecs:DescribeTaskDefinition` / `RegisterTaskDefinition`（リソース指定不可のため `*`）、`ecs:UpdateService` / `DescribeServices`（クラスタ `learn-aws-saas-ts` のサービス `learn-aws-saas-ts-api` / `learn-aws-saas-ts-worker` を明示）、`iam:PassRole`（`role/learn-aws-saas-ts-ecs-execution` / `-api-task` / `-worker-task` を明示し、`iam:PassedToService = ecs-tasks.amazonaws.com` の条件を付ける。IAM ポリシーは存在しないロールの ARN も書けるので、app 層が destroy 済みでも問題ない。ワイルドカードにすると `github_*` ロール自身にもマッチしてしまう。ロール名を変えるときは `infra/platform/iam.tf` も合わせる） |

### 値の受け渡し

CI は tfstate に触れない。各層の値は **GitHub Actions の Variables**（非秘匿）に一度登録する。対象はどれも常時起動層（`platform/` / `edge/`）の値で、セッションをまたいで変わらない。`just gh-vars` が `terraform output` から `gh variable set` で登録する（`gh` は mise の管轄外で、README に前提として記載する）。先に 7 値をすべて取得してから登録するので、どれかの output が取れなければ何も登録しない（空の値を登録しない）。

| Variable | 用途 |
|---|---|
| `AWS_ROLE_ARN_PUBLISH` / `AWS_ROLE_ARN_DEPLOY_WEB` / `AWS_ROLE_ARN_DEPLOY_API` | 各 workflow が assume するロール |
| `ECR_REPOSITORY_URL` | publish / deploy-api のイメージ参照 |
| `WEB_BUCKET` / `CLOUDFRONT_DISTRIBUTION_ID` | deploy-web の同期先と invalidate 対象 |
| `COGNITO_CLIENT_ID` | deploy-web の Vite ビルド（`VITE_COGNITO_CLIENT_ID`）。M6 で保留した「自動デプロイでの配線」の答え |

ローカルと CI で同じコマンドを読めるよう、CI も `just image-push` / `just web-deploy` を呼ぶ。両レシピは `ECR_REPOSITORY_URL` / `WEB_BUCKET` / `CLOUDFRONT_DISTRIBUTION_ID` を環境変数で上書きでき、未指定なら従来どおり `terraform output` を使う。

### CI 上の `AWS_PROFILE`

`mise.toml` の `[env]`（`AWS_PROFILE = "personal"`）は**外から渡した値を上書きする**。`justfile` は `mise exec --` 経由で走るので、CI で OIDC の認証情報を入れても、レシピの中では `personal` に戻され、`The config profile (personal) could not be found` で落ちる（空文字にしても `profile () could not be found` で落ちる）。

対処: **`mise.ci.toml`** に `[env] AWS_PROFILE = false`（unset）を置き、workflow の `env` に `MISE_ENV: ci` を設定する。`MISE_ENV` を付けなければ従来どおり `personal` のままで、ローカルには影響しない（`mise 2026.9.11` で確認済み）。

---

## マイルストーン（安い順・学習が先、支出は後）

**M0: 土台 — 完了**
- ✅ 設計を本ドキュメントに書いて commit
- ✅ `mise.toml` / `justfile` / `pnpm-workspace.yaml` / `turbo.json` / `biome.json` / `@repo/tsconfig`
- ✅ `@repo/contracts`（TypeBox スキーマ + Vitest）/ `@repo/core`（プレースホルダ）/ `apps/api`（health のみ）の骨組み
- ✅ `.pre-commit-config.yaml`（Biome / TFLint / hadolint / gitleaks）
- ✅ **ゲート①**: `set shell := ["mise", "exec", "--", "sh", "-c"]` で解決
- ✅ **ゲート②**: フォールバック不要と確認（Node の型除去 + pnpm symlink で `@repo/core` を直接解決できる）
- ✅ `infra/bootstrap/` 実装・apply 済み（tfstate バケット `learn-aws-saas-ts-tfstate-<account_id>` を作成。local state を commit）

**M1: platform 層 — VPC 不要で4要素を体感（月$1）**
- `infra/platform/` を `infra/bootstrap/` と同じファイル構成（main/variables/outputs/providers/versions.tf + README.md）で実装し、backend は bootstrap のバケットを参照する S3 backend（`key = "platform/terraform.tfstate"`）
- S3（アプリ用オブジェクト、非公開）/ DynamoDB（テーブル名 `items`、PK=`id` の String のみ。items ドメインの属性が固まるのは M4 以降だが DynamoDB はスキーマレスなので先に作って困らない）/ SQS+DLQ（`visibility_timeout=30秒`、`maxReceiveCount=3`）/ ECR（lifecycle policy で最新10個のみ保持）/ アプリ用シークレット（Secrets Manager。キー名だけ決めてダミー値のプレースホルダ。実際の外部 API キーは持たない想定）を apply
- **GitHub OIDC provider/role はここでは作らない。** 表（Terraform のレイヤー分割）には platform 層の内容として記載しているが、実際に使うのは M8（CI/CD）なので作るタイミングを合わせ、M8 でまとめて追加する
- `@repo/core` に `s3.ts` / `dynamodb.ts` / `sqs.ts` / `secrets.ts` の薄いクライアントラッパーを実装（ドメインロジックは含めない。M4 以降で items の CRUD を追加）し、ローカルから SSO 認証情報で直接叩いて動作確認
- **ここまで VPC も ALB も RDS も要らない。学びたい6要素のうち4つがこの時点で終わる**

**M2: network 層 — apply/destroy サイクルを体で覚える**
- VPC `10.0.0.0/16`（`ap-northeast-1a` / `1c` の2AZ）。public/private 各2つ、`/20` で4分割（`10.0.0.0/20`, `10.0.16.0/20`, `10.0.32.0/20`, `10.0.48.0/20`）
- NAT Gateway ×1（public subnet 1a に配置、EIP付き）。private subnet 1a/1c は共通の1つの private route table で NAT GW を共有する（コスト最優先。マルチAZ冗長化はしない）
- SG は ALB用/ECS用/RDS用の3つをこの層でまとめて作り、SG ID 同士の参照でチェーンを組む: `alb`（80/443 from `0.0.0.0/0`）→ `ecs`（`var.app_port`=3000 from `alb` SG）→ `rds`（5432 from `ecs` SG）。ALB/ECS/RDS 自体のリソースは M3/M4 で作るが、SG という「箱」と ingress ルールは VPC の一部としてここに置く（M3 で SSM 踏み台用の `bastion` SG と `rds` への追加 ingress ルールをこの層に追加する。詳細は「M3: data 層」節）
- ファイル構成は `infra/platform/` に倣いリソース種別ごとに分割（`vpc.tf` / `subnets.tf` / `routing.tf` / `security_groups.tf`）。命名は `this`/`main` を使わず用途名（`app`, `alb`, `ecs`, `rds` 等）
- outputs: `vpc_id` / `public_subnet_ids` / `private_subnet_ids` / `alb_security_group_id` / `ecs_security_group_id` / `rds_security_group_id` / `nat_gateway_id` / `aws_region`
- `just up` / `just down` は `network → data → app → edge` の4層を前提にしており、`data`/`app`/`edge` が未実装の現時点では動かせない。M2 では新規追加する単層コマンド `just tf-apply network` / `just tf-destroy network` で検証する。`up`/`down` への組み込みはレイヤーが揃うにつれ段階的に行う（M3 で `data` の行を追加、M4 で `app` の行を追加してバックエンドまで通しで動くようになり、M7 で `edge` の行を追加して完成する）
- 「なぜ private subnet に NAT が要るのか」を、private route table の `0.0.0.0/0` ルートを一時的に外して実際に確かめる（README.md に手順を記載。自動化はしない）

**M3: data 層 — RDS — 完了**

- ✅ PostgreSQL `db.t4g.micro`、`random_password` + Secrets Manager（recovery window 0）、SSM Session Manager のポートフォワードで接続、Drizzle でスキーマ定義 → `drizzle-kit generate` → migration 適用、seed で初期データ

**SSM 踏み台（bastion）が必須**: `AWS-StartPortForwardingSessionToRemoteHost` は SSM 管理下のインスタンスを起点に任意の `host:port` へフォワードする仕組みで、RDS 自体は SSM 管理ノードになれない。ECS Exec も interactive command のみでポートフォワードに対応しないため、M4（ECS）を待つ選択肢もない。**t4g.nano の EC2 を `infra/data/` に session 毎リソースとして追加する**（IAM ロールは `AmazonSSMManagedInstanceCore` のみ、SSH 鍵なし、パブリック IP なし、private subnet 配置。SSM Agent の通信は既存の NAT Gateway 経由 — VPC エンドポイントは M9 で比較対象として温存する）。

- ✅ **bastion の配置**: 実体（EC2・IAM ロール・instance profile）は `infra/data/`（RDS 接続専用でライフサイクルが一致するため）。SG という「箱」は M2 の慣習どおり `infra/network/security_groups.tf` に追加する（`aws_security_group.bastion` + `rds` への ingress ルール追加）。ingress は不要（SSM Agent は自分から接続しに行くだけ）、egress は 443 のみ許可（`ecs_https` と同じ理由）。実機検証では `tf-apply data` 完了直後に `aws ssm describe-instance-information` 上で `Online` になっており、待機は不要だった
- ✅ **AMI**: Amazon Linux 2023 arm64（t4g と同じ Graviton）。`data.aws_ami` の name filter ではなく、AWS が SSM Parameter Store で公開する最新 AMI ID（`/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64`）を参照する。命名規則変更に強く、常に最新
- ✅ **PostgreSQL バージョン**: `engine_version = "17"`（メジャーのみ固定、マイナーは AWS に任せる）。`db.t4g.micro` は 12〜18 系まで対応済みだが、17 系は実績のある安定版を選ぶ（TypeScript 5.9 系採用と同じ判断基準）
- ✅ **parameter group**: `aws_db_parameter_group.app`（family `postgres17`）に `rds.force_ssl = 1` を設定し、クライアント接続の TLS を強制する。空の箱にしない。実機で `aws rds describe-db-parameters` を確認したところ `rds.force_ssl` は静的パラメータではなく動的パラメータ（`ApplyType: dynamic`）で、`apply_method = "immediate"` で即時反映できる。また PostgreSQL 16 以降はエンジン既定値が既に `1` のため、`--source user` で見ると空リストになる（既定値と同じ値を設定した場合の正しい挙動）。TLS 強制の効果は `SHOW rds.force_ssl`（セッション内では `unrecognized configuration parameter` になり使えない）ではなく、`sslmode=disable` での接続が `no pg_hba.conf entry ... no encryption` で拒否されることを実地で確認した
- ✅ **暗号化**: `aws_db_instance.app` に `storage_encrypted = true`（デフォルトの AWS 管理キー、追加コストなし）
- ✅ **命名**: `username = "app"` / `db_name = "app"`（`admin`/`postgres` のような推測されやすい名前を避ける）。`identifier = "${var.project_name}-app"`（他層の `aws_vpc.app` 等と同じ命名慣習）
- ✅ **秘匿情報**: Secrets Manager には `{host, port, dbname, username, password}` の JSON を格納する。`random_password` で生成し **`ignore_changes` は付けない**（`infra/platform/secrets.tf` の `ignore_changes = [secret_string]` は手動投入値を Terraform に上書きさせないためのものだが、ここは `random_password` が Terraform 管理下にあり Terraform 側が正なので、`ignore_changes` を付けるとローテーション後に古いパスワードで固定されてしまう）
- ✅ **`random_password` の記号制約**: RDS のマスターパスワードは `/`・`@`・`"`・スペースを禁止する。デフォルトの `override_special` にはこれらが含まれるため、`override_special = "!#$%^&*()-_=+[]{}<>:?"` のように明示的に除外する（`terraform validate` は通るが `apply` 時に失敗する典型パターン）
- ✅ **`db-psql` の接続手順**: `terraform output` で取得した `bastion_instance_id` と RDS エンドポイントを使い、`aws ssm start-session --target <bastion_instance_id> --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters host=<rds_endpoint>,portNumber=5432,localPortNumber=5432` でトンネルを張り、別ターミナルで `PGSSLMODE=require psql -h localhost -p 5432 -U app -d app` で接続する（`verify-full` は RDS の CA 証明書バンドル取得が要るため採らない。`require` で経路暗号化のみ担保する現実的な落とし所）
- ✅ **Node（Drizzle）側は `sslmode=require` ではなく `sslmode=no-verify` を使う**: pg（node-postgres）は接続文字列の `sslmode` で明示的な ssl オプションを上書きする実装のため、`require` を渡すと証明書検証ありに解決され、SSM トンネル越しの `localhost` 接続が証明書・ホスト名検証で必ず失敗する。`no-verify` は pg-connection-string 拡張で `rejectUnauthorized: false` 相当（psql/libpq は `no-verify` を解さないため、`db-psql` だけは上記の `PGSSLMODE=require` を使う）
- ✅ **`session-manager-plugin` は mise の管轄外**: `aws ssm start-session`（`just db-tunnel`）は AWS CLI 本体とは別のプラグインバイナリを要求する。`mise.toml` の `awscli` パッケージはこれを含まないため、`mise install` だけでは足りず `brew install --cask session-manager-plugin` の個別インストールが要る（未インストールだと `SessionManagerPlugin is not found` で落ちる）
- ✅ **`manage_master_user_password` を採らない理由**（再掲）: RDS が所有するシークレットは Terraform リソースとして持てず recovery window を制御できないため、`just down` のたびに削除待ちシークレットが残り続ける恐れがある。`random_password` + 自前の `aws_secretsmanager_secret`（recovery window 0）なら destroy で確実に消え、状態が決定的になる。実機検証でも destroy 後の `just leaks` に削除待ちの DB シークレットは残らなかった
- ✅ **`just up`/`just down` は既に `data` 層を組み込み済み**（M0 時点でスケルトンとして先に書かれていた）。M3 で `infra/data/` を実装し、通しで動くことを確認した
- ✅ **`just leaks` に `aws ec2 describe-instances` を追加**（消し忘れた bastion の t4g.nano を検知対象にする。忘れると ~$3/月）。実機検証の destroy 後は NatGateways/Reservations/Addresses/LoadBalancers/DBInstances がすべて空で、残っていたのは platform 層の常設シークレットのみだった
- ✅ 実機検証: `just tf-apply network` が30リソース、`just tf-apply data` が10リソースを作成（RDS 作成が ~7分で支配的）。`just db-migrate` → `just db-seed`（`seeded 2 items`）→ `just db-check`（`items rows: 2`）が成功し、`db-seed` の再実行でも件数は増えない idempotent な挙動を確認。`just --yes tf-destroy data` で10リソース、`just --yes tf-destroy network` で30リソースを破棄

**M4: app 層 — バックエンドが全部繋がる — 完了**
- `turbo prune` → Docker ビルド → ECR push → ECS Fargate で api / worker 起動 → ALB 経由でアクセス
- **task role と task execution role の使い分け**をここで明示的に扱う（Fargate の定番のつまずきポイント）
- CloudWatch Logs でログを追う

**items ドメインロジック（`@repo/core` に追加）**: `@repo/contracts` の `Item`（RDS行 + DynamoDB status の合成）と `packages/core/src/db/schema.ts` の `items` テーブルはすでに存在する。`@repo/core` に `items.ts` を新設し、api/worker 双方から呼ぶ:
- `createItem(input)` — RDS に insert → DynamoDB に `{id, status: 'pending'}` を put → SQS に `{id}` を send
- `getItem(id)` — RDS の行 + DynamoDB の status を合成して `Item` を返す（RDS 行が無ければ `undefined`）
- `processItem(id)` — worker 用。RDS から読み直し、S3 に `items/<id>.json`（title/note/processedAt のダミースナップショット）を保存 → DynamoDB の status を `'processed'` に更新
- **`'failed'` ステータスは型だけ用意し、M4 では作らない**（happy path のみ実装。SQS の redrive policy は M1 で設定済みなので DLQ 自体は機能する）
- worker は `receiveMessages` → 各メッセージで `processItem` → 成功したら `deleteMessage` → ログ出力、のループ。例外はログを出すだけでメッセージを消さない（再配送に任せる。DLQ 以降のハンドリングは対象外）

**Docker（`turbo prune` 必須。api/worker 共用イメージの決定は変更なし）**: リポジトリ直下に1つの `Dockerfile`。`turbo prune --scope=@repo/api --scope=@repo/worker --docker` で剪定 → `pnpm install --frozen-lockfile` → `turbo run build`（`packages/*` のみビルドされる。apps は build タスクを持たないため対象外）→ ランタイムイメージ。デフォルト `CMD` は api 向け、ECS の worker タスク定義側で `command` を worker 向けに上書きする

**`infra/app/`**:
- ECS クラスタ、CloudWatch Logs ロググループ ×2（`/ecs/<project>-api` / `/ecs/<project>-worker`）
- IAM: task execution role は api/worker で共用（ECR pull・Logs書き込みのみ、ビジネス権限を含まないため）。**task role は api/worker で分離**（api: DynamoDB put/get・SQS send・Secrets Manager(db secret) get / worker: DynamoDB put・S3 put・SQS receive/delete・Secrets Manager(db secret) get）— api は S3 を一切触らないため権限を持たせない。IAM の最小権限原則を学習する狙い
- ALB（public subnet）+ target group（`target_type = "ip"`、`/healthz` ヘルスチェック）+ HTTP(80) リスナーのみ（HTTPS/ACM は M7 で CloudFront 側に任せる）。**api サービスのみ** ALB に紐付ける。worker は SQS をポーリングするだけなので ALB 不要
- ECS サービス ×2（api: ALB 配下・private subnet・`ecs` SG / worker: ALB なし・private subnet・`ecs` SG）。SG は M2 で作成済みの `ecs` SG（ALB からの app_port ingress + RDS/HTTPS egress）がそのまま両サービスの要件を満たすため変更不要
- タスク定義の環境変数でリソース識別子（S3バケット名・DynamoDBテーブル名・SQSキューURL・DB secret ARN 等）を platform 層・data 層の `terraform_remote_state` から注入する

**M5: Cognito — 完了**
- ✅ User Pool / App Client、api に JWT 検証プラグイン
- ALB の `authenticate-cognito` リスナーアクションは **HTTPS リスナー必須**のため使えない。アプリ層での JWT 検証が唯一の選択肢
- ✅ JWT検証は `aws-jwt-verify` の `CognitoJwtVerifier`（tokenUse: access）を使用。`apps/api/src/plugins/auth.ts` が `verifyToken` を依存として注入する設計にし、ユニットテストは実Cognitoに繋がずフェイク関数で検証した
- ✅ Cognito App Client は自己サインアップ無効（`admin_create_user_config.allow_admin_create_user_only = true`）。Hosted UI / OAuth コールバックURLはM6でフロントのログイン方式が決まってから追加する
- ✅ 実機検証: ALBのDNS名への `curl -X POST /api/items` がJWTなしで401、`aws cognito-idp admin-initiate-auth`（`ADMIN_USER_PASSWORD_AUTH`）で取得したJWTありで201を返すことを確認した。`GET /api/items/:id` も同様にJWTなしで401・ありで200

**M6: フロントエンド（ローカルのみ） — 完了**
- `apps/web` を Vite + React で実装、`@repo/contracts` 経由で API を呼ぶ
- Vite dev server の proxy で `/api` を **ローカル起動の `apps/api`** に転送してフルスタックで動作確認
- Cognito ログインを組み込む（localhost は HTTPS 不要）
- **この段階では CloudFront・ALB・app 層（ECS）は要らない。** ただし `apps/api` をローカル起動してフロントと実際に繋ぐには、`network`/`data` 層（実 RDS。`DB_SECRET_ARN` はこの層由来）は apply 済みで課金が発生している必要がある。ローカルの `apps/api` から RDS へは SSM トンネル経由で到達する（具体的な手順は README の「ローカルでのフロントエンド確認」〔M6で追加〕を参照）。それでも M2〜M4 と並行して着手してよい

**バックエンド追加スコープ（M6着手時に判明。一覧APIが存在しなかった）**:
- `GET /api/items` を新設する。`@repo/contracts` に `ItemList = Type.Array(Item)` を追加し、`packages/core/src/items.ts` に `listItems(deps): Promise<Item[]>` を追加する
- 実装は RDS の `items` テーブルを `createdAt desc` で全件 select → 各行について DynamoDB の status を取得し `composeItem`（既存関数）で合成する。N+1 クエリになるが学習用途でデータ量が少ないため許容し、`getItem` との実装の一貫性を優先する
- ページネーションは実装しない（対象外の明示。件数が増えたら別マイルストーンで検討）
- `apps/api/src/routes/items.ts` に `GET /api/items` を追加。既存2ルートと同じ `preHandler: app.authenticate` で認証必須にする

**apps/web の構成**:
```
apps/web/
├── package.json
├── vite.config.ts        # dev server proxy: /api → http://localhost:3000
├── tsconfig.json         # @repo/tsconfig/app.json を extends + lib dom / jsx 追加
├── index.html
├── .env.local            # 未commit。VITE_COGNITO_CLIENT_ID / VITE_AWS_REGION
├── .env.template         # commit対象。キーのみ
└── src/
    ├── main.tsx           # ReactDOM.createRoot + QueryClientProvider
    ├── App.tsx            # 認証状態で LoginForm / ItemsPage を出し分け（ルーティングなし）
    ├── auth/
    │   ├── cognito.ts     # @aws-sdk/client-cognito-identity-provider の InitiateAuthCommand ラッパー
    │   └── useAuth.ts     # accessToken を React state で保持するフック（ログイン/ログアウト）
    ├── components/
    │   ├── LoginForm.tsx
    │   ├── ItemList.tsx   # TanStack Query の useQuery で GET /api/items
    │   └── CreateItemForm.tsx  # useMutation で POST /api/items → 成功時に一覧を invalidate
    └── api/
        └── client.ts      # fetch ラッパー。Authorization: Bearer <token> を付与、401時にログアウト状態へ
```

**設計判断**:
- **認証方式は直接ログイン（USER_PASSWORD_AUTH）**。Hosted UI / OAuth は使わない。`infra/platform/cognito.tf` の Cognito App Client には既に `ALLOW_USER_PASSWORD_AUTH` が設定済み（M5で先行して用意されている）
- **Cognitoクライアントは `@aws-sdk/client-cognito-identity-provider` の `InitiateAuthCommand` を直接呼ぶ薄い実装**を採用（aws-amplify/auth は不採用。Hosted UI/OAuthを使わないためAmplifyのセッション管理機能が過剰で、`@repo/core` のAWS SDK v3利用パターンとも一貫する）
- **App Client ID / AWS リージョンは `apps/web/.env.local`（未commit）に Vite 環境変数として手動設定**する（`InitiateAuthCommand` は `ClientId` のみを要求し `UserPoolId` は不要なため、渡すのは Client ID のみでよい）。値は `infra/platform` の `terraform output` から取得する。`.env.template` をcommitしてキーのみ残す。M8（CI/CD）で自動デプロイに載せる際は配線方法を見直す
- **access tokenはReact stateのみで保持**（sessionStorage/localStorageは使わない）。リロードでログイン状態は失われる。refresh tokenの扱いはM6のスコープ外（App Clientでは`ALLOW_REFRESH_TOKEN_AUTH`を有効化済みだが未使用）。access tokenが失効しAPIが401を返したら、ログイン画面に戻すだけのシンプルな挙動にする
- **画面はルーティングライブラリなしの単一ページ**。認証状態（`useAuth`のaccessTokenがnullか否か）で `LoginForm` と 一覧＋作成フォーム を出し分ける。React Routerは導入しない
- **CORSは不要**。Vite dev serverのproxyでローカルの `apps/api`（`http://localhost:3000`）に転送し同一オリジンに見せるため、`apps/api` 側にCORS設定を追加しない
- **テストはVitest + Testing Library（jsdom）**。`LoginForm` / `ItemList` / `CreateItemForm` を最低限カバーする。Cognito呼び出しとfetchはモックし、ユニットテストは実AWS・実Cognitoに一切繋がない（プロジェクト方針を踏襲）
- **エラーハンドリング**: ログインエラー（`NotAuthorizedException`等）はフォーム内にメッセージ表示。API側の401はログアウト、それ以外のエラーは一覧/フォームにエラーメッセージを表示するのみで、リトライ機構は作り込まない

**M7: edge 層 — S3 + CloudFront で本番配信 — 完了**
- ✅ フロント用 S3（非公開）+ CloudFront + OAC
- ✅ 2オリジン構成（default → S3、`/api/*` → ALB）と、SPA 用の `custom_error_response`
- ✅ `just up` に「`app/` の後に `edge/` を ALB DNS 付きで再 apply」を組み込む。`just web-deploy` でフロントを配信
- ➖ Cognito のコールバック URL の設定は**不要になった**（M6 で直接ログインに決めたためコールバック URL 自体を使わない。実装計画 `2026-09-17-m7-edge-layer.md` の Self-Review 参照）
- 実機検証の結果は `infra/edge/README.md` に記録済み

**M8: CI/CD — 責務を分けた 4 workflow — 完了**

設計の詳細は「CI/CD」節。ここでは作業項目だけを挙げる。

- ✅ `infra/platform/` に GitHub OIDC provider と `github_publish` / `github_deploy_api` ロール、`infra/edge/` に `github_deploy_web` ロール（provider は data source で参照）。ロール ARN を outputs に出す。信頼ポリシーの `sub` は `var.github_subject_prefix`（`repo:<owner>@<owner_id>/<repo>@<repo_id>`）+ `:ref:refs/heads/main`
- ✅ `infra/app/ecs.tf` の両 `aws_ecs_service` に `ignore_changes = [task_definition]`
- ✅ `mise.ci.toml`（`AWS_PROFILE` の unset）
- ✅ `justfile`: `image-push` / `web-deploy` を環境変数で上書き可能にし、タグを `git rev-parse --short=7 HEAD` に統一、`gh-vars` / `gh-subject-prefix` を新設
- ✅ `.github/workflows/` に `ci.yml` / `publish-image.yml` / `deploy-web.yml` / `deploy-api.yml`（`ci` / `publish-image` は ECS が ARM64 なので `ubuntu-24.04-arm`、`ci` は tag の push では動かさない）
- ✅ README に Variables の一覧と初回セットアップ（`gh auth login` → `just gh-subject-prefix` の出力を `.mise.local.toml` の `TF_VAR_github_subject_prefix` に設定 → apply → `just gh-vars`）を追記

実機検証の結果:

- ブランチの push で `ci.yml` が初回から緑（arm ランナー `ubuntu-24.04-arm` で約 2 分。mise は `mise.ci.toml` を問題なく読み込み、tflint の plugin 取得も通った）。`just lint` に Biome が入って実際に動くようになった（未使用 import の既存警告が 1 件出るが失敗はしない）
- main での初回実行は、OIDC の `sub` が不変サブジェクト形式（所有者/リポジトリの ID 入り）で信頼ポリシーと一致せず `Not authorized to perform sts:AssumeRoleWithWebIdentity` で失敗した。信頼ポリシーを `var.github_subject_prefix` に置き換えて解消（詳細は上の「認証（GitHub OIDC）」）。修正後、失敗した 2 つの run の再実行と、修正 PR のマージ後の連鎖実行がどちらも成功した
- `publish-image`: ECR に 7 桁 SHA タグが発行され、イメージは linux/arm64。同じ SHA の再実行は `skip: ... は発行済み` で成功する（IMMUTABLE でも落ちない）。x86 のランナーで作った amd64 イメージは ECS（ARM64）で動かないため、arm ランナーにしたこと（最終レビューで発覚）が、実際に CI が作ったイメージが Fargate で起動することで裏づけられた（`/healthz` が 200）
- `deploy-web`: CloudFront 経由で SPA が返り、存在しないパスも 403→`index.html` のフォールバックで 200、CI のビルドに `VITE_COGNITO_CLIENT_ID` が埋め込まれている。ALB が無いときの `/api/*` は SPA の HTML にフォールバックする
- `deploy-api`（課金セッション 1 回）: `just up`（api/worker とも `image_tag` は 1 つ目の SHA）の後、2 つ目の SHA で実行し、api・worker の両方でタスク定義のリビジョンが 4 → 5 に上がり、イメージだけが差し替わって、環境変数・ロール・ARM64 は引き継がれた。ALB の `/healthz` は 200、`terraform plan app` は `No changes`（`ignore_changes = [task_definition]` が効いている）。`iam:PassRole` の明示 ARN と、追加の IAM 権限なしで `amazon-ecs-deploy-task-definition` が動くことも確認できた
- 失敗系: 存在しない SHA は `ECR に <SHA> がありません…`、`app/` が無い状態は `<サービス> が ACTIVE ではありません（status=INACTIVE）。app 層が apply されていません…` で、どちらもサービスに触れずに分かるメッセージで失敗する
- `just down` の後の `just leaks` は、platform 層の常設シークレット以外すべて空。今月の累計コストは約 $1（Cost Explorer の反映遅れを含む）
- edge の初回 apply で、main に取り込み済みだった CloudFront の修正（`PriceClass_200` と 404 ルールの削除）が実環境に未適用だったため、同時に反映された

**（オプション）M9: NAT を VPC エンドポイントに置き換えて比較**
- Gateway 型(S3/DynamoDB)は無料、Interface 型は各 ~$7-8/月。コストと構成の違いを実測する

**（オプション）M10: KMS — 鍵を自分で持つ（サービス統合 + アプリ側エンベロープ暗号化） — 完了**

これまでの暗号化はすべて「AWS 任せ」（S3 は SSE-S3 の `AES256`、RDS は AWS 管理キー）。M10 では顧客管理キー（CMK）を 1 本作り、**KMS の使い方を 2 通り**体験する。実装計画は [`docs/superpowers/plans/2026-11-21-m10-kms.md`](../plans/2026-11-21-m10-kms.md)。

**鍵の置き方（先に決めたこと）**
- **鍵は `platform/` に 1 本だけ**（`aws_kms_key.app`、alias `alias/<project>-app`）。CMK は削除に最低 7 日の待機（`deletion_window_in_days` は 7〜30）が要るため、セッション毎の層に置くと `just down` のたびに削除待ちの鍵が残る。`manage_master_user_password` を採らなかった理由（「シークレットと destroy 運用」節）と同じ罠。コストも CMK 1 本 $1/月で予算（~$10）の約 1 割なので、用途ごとに分けず共有する
- **鍵ポリシーはアカウント root への委譲（`kms:*`）だけ。** 鍵の利用許可は IAM ポリシー側で書く。root 委譲を外すと、ローカルの SSO ロールを含めて IAM では鍵に触れなくなり、締め出しの危険がある
- **ローテーションは `enable_key_rotation = true`（`rotation_period_in_days = 365`）。** 鍵 ID は変わらず、過去の暗号文はそのまま復号できる。ローテーション 1 回目と 2 回目にそれぞれ $1/月が加算され、2 回目で頭打ち（2026-12-05 に料金ページで確認。1 年後 $2/月、2 年後以降 $3/月）。根拠は `infra/platform/README.md`
- **IAM の `Resource` には鍵 ARN を書く。alias ARN では一致しない。** alias は SDK 呼び出しの `KeyId` にだけ使える

**例 A — サービス統合（S3 の SSE-KMS）**
- `platform/` のアプリ用バケットの既定暗号化を `AES256` から `aws:kms`（`kms_master_key_id` = 鍵 ARN、`bucket_key_enabled = true` は既存のまま）に切り替える。**`edge/` の配信用バケットと `bootstrap/` の tfstate バケットは `AES256` のまま**（CloudFront OAC に鍵ポリシーを足す話はこの学習の主題から外れる。tfstate は壊せない土台）
- worker の task role に `kms:GenerateDataKey` を足す。条件は `kms:ViaService = s3.<region>.amazonaws.com`（S3 経由でしかこの鍵を使えない）。api は S3 を触らないので何も足さない。**鍵ポリシー（root 委譲）と IAM の両方が許して初めて通る**二重の関門と、「足し忘れは実行時にしか分からない」ことを体感するのが目的
- 切り替え前に書かれたオブジェクト（SSE-S3）は、そのまま読める（再暗号化されない）

**例 B — アプリ側エンベロープ暗号化（`items.note`）**
- `note` を保存前に暗号化し、取得時に復号する。**`Encrypt` を直接呼ばずエンベロープ方式（`GenerateDataKey` → AES-256-GCM）にする理由**: `Encrypt` の平文上限は 4096 バイトで、`note` は最大 2000 文字（日本語は 1 文字 3 バイトなので最大約 6000 バイト）に収まらない。これが「なぜ実務はエンベロープか」の実例になる
- 暗号文は `v1.<暗号化データキー>.<iv>.<暗号文>.<tag>`（各 base64url、1 本の文字列）として **既存の `note` text 列にそのまま入れる**。スキーマ変更・migration は無し
- **暗号化コンテキストは `{ table: "items", column: "note", rowId: <行の uuid> }`。** 行の uuid は DB の既定値ではなくアプリ側で生成して insert に渡す（暗号化を insert の前に行うため）。これで「ある行の暗号文を別の行にコピーしても復号できない」ことを実際に確かめられる
- **復号できるのは api だけ。** worker は復号せず、S3 のスナップショットには暗号文のまま入る（worker は `note` の平文を一度も見ない）。api の task role には `kms:GenerateDataKey` / `kms:Decrypt` を、`kms:EncryptionContext:table = items` を必須にする条件付きで与える
- データキーのキャッシュはしない（リクエスト毎に KMS を呼ぶ）。`listItems` は行ごとに Decrypt を 1 回呼ぶ（既存の N+1 に上乗せ）。学習用途で許容し、AWS Encryption SDK のキャッシュは対象外にする
- 既存の平文の `note` を持つ行の移行はしない（RDS は毎セッション作り直す）。暗号文の形式でない値を読んだら黙って返さず例外にする
- 低レベルの KMS 呼び出しは `@repo/core` の `kms.ts`（`generateDataKey` / `decryptDataKey`）、暗号化の組み立ては `field-cipher.ts`（`FieldCipher`）に分け、items のドメイン関数には `FieldCipher` を依存として注入する（テストは KMS に繋がずフェイクで検証）

**やらない（比較表にだけ残す）**

| 対象 | CMK にした場合の違い |
|---|---|
| SQS | `kms_master_key_id` を 1 行足すだけ。送信側に `GenerateDataKey`+`Decrypt`、受信側に `Decrypt` が要る。`kms_data_key_reuse_period_seconds`（既定 300 秒）が KMS 呼び出し回数＝コストに効く |
| DynamoDB | `server_side_encryption { kms_key_arn }`。呼び出し側に鍵の権限が要る |
| Secrets Manager | `kms_key_id`。`aws/secretsmanager`（AWS 管理キー）なら task role に何も足さなくてよかったが、CMK にすると読む側に `Decrypt` が要る |
| RDS | `kms_key_id` を変えるとインスタンスが作り直しになる（`data/` は毎セッション作り直すので無害）。鍵は `platform/` にあるので data 層から `terraform_remote_state` で参照する |

**実機で確かめること（M10 の受け入れ条件は「検証方法」節）**: `head-object` で `aws:kms`、`note` 列が暗号文、CloudTrail の KMS イベント、worker の権限を一時的に外して AccessDenied、行をまたいだ暗号文のコピーで `InvalidCiphertextException`、鍵の無効化で全 API が止まる（鍵 = キルスイッチ）。

**実機で分かったこと（2026-12-05、イメージ `4ae14e0`）**
- ✅ 日本語 2000 文字の `note` を POST → 201 で平文、GET も同じ平文。DB の `note` は `v1.AQIDAHiG9…`（8290 文字）の暗号文。`Encrypt` の 4096 バイト上限を超える値がエンベロープで通ることを確認
- ✅ 例 A: 新しいオブジェクトは `head-object` が `aws:kms` / 鍵 ARN / `BucketKeyEnabled: True` で、中の `note` は暗号文のまま。切り替え前（9 月）のオブジェクトは `AES256` のまま読める
- ✅ CloudTrail: api の task role の `GenerateDataKey` / `Decrypt` に `{table, column, rowId}` が載る。worker の `GenerateDataKey` は `invokedBy: fas.s3.amazonaws.com`（S3 が代理で呼ぶ）で、コンテキストは `aws:s3:arn`。反映は数分遅れた
- ✅ 5-a（worker の KMS 文を外す）: worker のログに `AccessDenied ... kms:GenerateDataKey ... because no identity-based policy allows`。可視性タイムアウト 30 秒 × `maxReceiveCount` 3 で、**約 1.5 分で DLQ に落ちる**。権限を戻しただけでは復旧せず、`aws sqs start-message-move-task` で DLQ から redrive して `processed` になった。DLQ の `ApproximateNumberOfMessages` はしばらく 0 のままだった（近似値の遅れ）ので、件数ではなく `receive-message` で確かめる
- ✅ 5-b（行 A の暗号文を行 B にコピー）: `GET /api/items/<B>` が 500、`InvalidCiphertextException`（`rowId` が違うので KMS がデータキーを返さない）。**壊れた行が 1 行あると `GET /api/items`（一覧）全体も 500 になる**。今の `listItems` は行ごとの失敗を握りつぶさないため（設計どおりだが、一覧の可用性とのトレードオフ）
- ✅ 5-c（`disable-key`）: **1 秒以内に効いた**。api の GET / POST とも `DisabledException` で 500、S3 の `GetObject` も `KMS.DisabledException`。`enable-key` でも即座に復旧した
- `get-key-rotation-status` は alias を受け付けない（`InvalidArnException`）。鍵 ID で聞く
- ✅ `just down` → `just leaks` で NAT / EC2 / EIP / ALB / RDS がゼロ、シークレットは常設の `learn-aws-saas-ts/app` だけ（DB 認証情報のシークレットは削除待ちにも残らない）。鍵は platform の常設なので残るのが正常。`just cost-report` は当月 $0.068（見積もり）で、KMS の $1 は当日時点では未反映

---

## 主要なファイル

| パス | 役割 |
|---|---|
| `mise.toml` | ツールのバージョン固定。node は LTS 24.19.0 |
| `justfile` | 全コマンドの集約。`just --list` が学習の索引 |
| `turbo.json` | build / test / lint / typecheck のタスクグラフ |
| `infra/bootstrap/` | tfstate バケット。local state を commit |
| `infra/{platform,edge,network,data,app}/` | 各層。5ファイル + README.md |
| `packages/tsconfig/` | 共有 tsconfig（`base` / `library` / `app`） |
| `packages/contracts/` | TypeBox スキーマ。api と web の契約 |
| `packages/core/` | AWS / Drizzle / キュー / ドメイン |
| `apps/api/src/server.ts` | Fastify 組み立て（テストから直接呼ぶ） |
| `apps/worker/src/main.ts` | SQS コンシューマ |
| `apps/web/` | Vite + React SPA |
| `Dockerfile` | `turbo prune` 前提。api / worker 共用 |
| `.pre-commit-config.yaml` | Biome / TFLint / hadolint / gitleaks |
| `.github/workflows/{ci,publish-image,deploy-web,deploy-api}.yml` | CI（検証）と CD（発行・反映）。CI 側で actionlint も実行 |
| `mise.ci.toml` | CI 用の mise 設定。`AWS_PROFILE` を unset して OIDC 認証を通す（`MISE_ENV=ci`） |
| `README.md` | セットアップ手順とコスト運用の注意 |

---

## 検証方法

各マイルストーンの完了条件:

- **M0** — `just --list` がグループ付きで出る（確認済み）。`just test` と `just typecheck` が緑（確認済み）。`just tf-validate` が通る（確認済み）。ゲート①②の結論が本ドキュメントに書かれている（本節）
- **M1** — ローカルから S3 put / DynamoDB put / SQS send-receive / Secrets Manager get が成功する
- **M2** — `just tf-apply network` → `terraform output` で subnet ID が出る → `just tf-destroy network` → `just leaks` が全てゼロ件
- **M3** — SSM ポートフォワード経由で psql が繋がり、Drizzle の migration 済みテーブルが見える（確認済み。`items` テーブルが見え、migration 管理テーブル `__drizzle_migrations` は `drizzle` スキーマにあるため `table_schema = 'public'` 前提の一覧には出ない）
- **M4** — ALB の DNS 名に `curl -X POST /api/items` して 201、RDS/DynamoDB/S3 の3箇所に反映され、worker のログに処理完了が出る
- **M5** — JWT なしで 401、Cognito 発行の JWT ありで 201（`aws cognito-idp admin-initiate-auth` でトークン取得）
- **M6** — `just dev-all`（ローカル api + Vite）でブラウザから作成・一覧ができ、ログイン／ログアウトが動く
- **M7** — CloudFront の URL をブラウザで開いて SPA が表示され、同一オリジンの `/api/items` が**Authorization ヘッダ付きで**叩けて（＝401 にならない）、リロードしても SPA ルーティングが 404 にならない
- **M8** — 課金セッションを 1 回にまとめて確認する
  1. `just gh-subject-prefix` の出力を `.mise.local.toml` の `TF_VAR_github_subject_prefix` に設定してから、`platform/` → `edge/` を apply（OIDC provider と 3 ロール）し、`just gh-vars` で Variables を登録する
  2. `app/` が無い状態で main にマージし、CI が緑になる → `publish-image` が走って ECR に SHA タグが増える → `deploy-web` が走って CloudFront 経由で反映される
  3. `just up`（`image_tag` は発行済みの SHA A）の後、別の SHA B を main に発行し、`deploy-api` を手動実行する。タスク定義のリビジョンが上がり、api / worker の両サービスが安定し、`/healthz` が応答する
  4. `just down` の後に `just leaks` で消し残しがゼロ （確認済み）

- **M10（オプション）** — 課金セッションを 1 回にまとめて確認する
  1. `platform/` を apply すると、`aws kms describe-key --key-id alias/<project>-app` が `Enabled`、`get-key-rotation-status`（alias 不可。鍵 ID で聞く）が有効を返し、ローカルの SSO ロールから `aws kms generate-data-key` が通る
  2. `just up` の後に `POST /api/items`（`note` 付き、日本語 2000 文字を含む）が 201 で平文の `note` を返し、`GET /api/items/:id` も平文を返す
  3. `just db-psql` で見ると `items.note` が `v1.` で始まる暗号文になっている。`aws s3api head-object` で `items/<id>.json` が `ServerSideEncryption: aws:kms`・`SSEKMSKeyId` = 鍵 ARN で、中の `note` は暗号文のまま
  4. `aws cloudtrail lookup-events`（`EventSource = kms.amazonaws.com`）に、api の task role の `GenerateDataKey` / `Decrypt`（暗号化コンテキスト付き）と、worker の task role 由来の `GenerateDataKey`（S3 経由）が出る
  5. 実験（いずれも結果を本節に追記する）: worker の KMS 権限を外して再 apply → worker のログに AccessDenied でメッセージが再配送される／ある行の `note` を別の行にコピー → `GET` が失敗し `InvalidCiphertextException`／`aws kms disable-key` → `GET`・worker とも失敗し、`enable-key` で復旧する
  6. `just down` の後の `just leaks` は従来どおり（鍵は platform の常設リソースなので消えない）。`just cost-report` で KMS が $1 前後であること

**コスト検証（毎セッション必須）**: `just down` の後に `just leaks` と `just cost-report` を実行し、NAT / EIP / ALB / RDS / 削除待ちシークレットがゼロであることを確認する。

---

## 明示的にやらないこと

- 独自ドメイン / Route53 / ACM（未所持。HTTPS は CloudFront のデフォルト証明書で足りる）
- マルチ環境（dev/stg/prod）、Terraform workspace
- API Gateway（ALB + Fargate と役割が重複）
- マルチテナント分離の作り込み（構成を学ぶのが目的。SaaS のテナント設計は別テーマ）
- Terragrunt（層の分割と `terraform_remote_state` の配線を自分で書くことが学習目的なので抽象化しない）
- 共通 Terraform モジュールの抽出（各層に直接書いたほうが読んで学べる）
- LocalStack / testcontainers（ユニットテストは AWS に繋がない方針。統合確認は実 AWS で手動）
- Next.js（SSR サーバの置き場所が要り、Fargate の API と役割が競合する。SPA + S3/CloudFront のほうがこの構成では素直）
- Changesets（パッケージを npm に publish しないので不要）
- `@fastify/autoload` / `tsx`（前者は挙動未検証のため明示登録を採用、後者は Node ネイティブの型除去で足りる）
- KMS（M10）で、用途ごとの複数鍵・マルチリージョンキー・AWS Encryption SDK・データキャッシュ・`edge/` と `bootstrap/` バケットの SSE-KMS 化・SQS/DynamoDB/Secrets Manager/RDS の CMK 化（比較表だけ残す）
- TypeScript 7.0（Go 移植のネイティブコンパイラ。`latest` タグだが出たばかりでエコシステムの追随が未知数のため、枯れている 5.9系を採用）
