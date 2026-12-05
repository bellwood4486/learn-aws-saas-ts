# platform

常時起動する土台リソースを作る層。S3（アプリ用オブジェクト）、DynamoDB（`items` テーブル）、SQS+DLQ、ECR（api/worker 共用）、アプリ用シークレット、Cognito User Pool/App Client、アプリ用 KMS キー（M10）を持つ。

## 依存

- `infra/bootstrap/`（tfstate バケット。`just tf-plan platform` / `just tf-apply platform` が `-backend-config` で自動的に配線する）

## 出力

| 名前 | 用途 |
|---|---|
| `app_bucket` | アプリ用オブジェクト格納バケット名 |
| `app_bucket_arn` | 同バケットの ARN |
| `items_table_name` | items DynamoDB テーブル名 |
| `items_queue_url` | items SQS キューの URL |
| `items_dlq_url` | items DLQ の URL |
| `ecr_repository_url` | api/worker 共用 ECR リポジトリの URL |
| `app_secret_arn` | アプリ用シークレットの ARN（値は含まない） |
| `aws_region` | 全層で共通のリージョン |
| `cognito_user_pool_id` | Cognito User Pool の ID |
| `cognito_user_pool_client_id` | Cognito App Client の ID |
| `github_publish_role_arn` | publish-image.yml が assume するロールの ARN |
| `github_deploy_api_role_arn` | deploy-api.yml が assume するロールの ARN |
| `app_kms_key_arn` | アプリ用 KMS キーの ARN（IAM の `resources` と S3 の既定暗号化に使う） |
| `app_kms_alias_name` | アプリ用 KMS キーの alias 名（CLI での確認用。IAM には使わない） |

## 注意

- **GitHub OIDC provider と CI/CD 用ロール 2 本（`github_publish` / `github_deploy_api`）はこの層にある。** `github_deploy_web` は権限の対象（S3 / CloudFront）と同じ `infra/edge/` にある。3 ロールとも信頼ポリシーの `sub` は `repo:<owner>@<owner_id>/<repo>@<repo_id>:ref:refs/heads/main` のみ（GitHub の不変サブジェクト。名前ではなく ID で固定する）。`repo:<owner>@<owner_id>/<repo>@<repo_id>` は `var.github_subject_prefix`（デフォルト無し）で受け、`just gh-subject-prefix` で取得した値を git 管理外の `.mise.local.toml` の `TF_VAR_github_subject_prefix` に設定して渡す。terraform を直接叩くときも同じ環境変数を渡す
- OIDC provider はアカウントに同じ URL のものを 1 つしか作れない。既に存在する場合は `terraform import aws_iam_openid_connect_provider.github <ARN>` で取り込む
- **`edge/` はこの層の OIDC provider を data source で参照するため、apply 順は `platform/` → `edge/`**
- アプリ用シークレットの値はダミー（`REPLACE_ME`）。実際の外部 API キーは持たない
- ECR は `image_tag_mutability = "IMMUTABLE"`。`latest` タグは使わず commit SHA でタグ付けする運用（M8）に合わせている
- 常時起動層なので `just down` の対象外
- **アプリ用 KMS キー（`aws_kms_key.app`、alias `alias/learn-aws-saas-ts-app`）はこの層にある。** CMK の削除は最低 7 日の待機になり、その間は同じ alias を取り直せない。セッション毎の層に置くと `just down` のたびに削除待ちの鍵が残るので、常設のこの層に置く（spec「destroy 運用で必ず踏む罠」6）
- **鍵は 1 本だけ（S3 の SSE-KMS と `items.note` の暗号化で共有）。** CMK は 1 本 $1/月（時間按分）で、予算（~$10/月）の約 1 割。用途ごとに分けると本数分だけ費用が増えるので分けない
- **ローテーションの料金（2026-12-05 に [AWS KMS の料金ページ](https://aws.amazon.com/kms/pricing/) で確認）。** 自動ローテーションを有効にした鍵は、1 回目と 2 回目のローテーションでそれぞれ $1/月（時間按分）が加算され、3 回目以降は課金されない（加算は 2 回目で頭打ち）。`rotation_period_in_days = 365` なので、1 年後に $2/月、2 年後に $3/月で止まる。API リクエストは全リージョン合計で月 20,000 件まで無料
- **鍵ポリシーはアカウント root への `kms:*` 委譲だけ。** 鍵を使える主体は IAM ポリシー側で決める。この委譲を外すと、ローカルの SSO ロールを含めて IAM では鍵に触れなくなる
- **IAM ポリシーの `resources` には鍵 ARN（`app_kms_key_arn`）を書く。alias ARN では一致せず AccessDenied になる。** alias は CLI / SDK の `KeyId` にだけ使う
- **platform を destroy すると、この鍵で暗号化した S3 オブジェクトや `items.note` の暗号文は読めなくなる。** 鍵は削除待ちに入り、待機期間（7 日）が過ぎると復旧できない
- **アプリ用バケットの既定暗号化は SSE-KMS（`aws:kms`、鍵はアプリ用 KMS キー、`bucket_key_enabled = true`）。** M10 で SSE-S3（`AES256`）から切り替えた。切り替え前に書かれたオブジェクトは再暗号化されず SSE-S3 のまま読める。書き込む側（worker の task role）には `kms:GenerateDataKey` が要り、足し忘れても plan / apply は通って実行時に AccessDenied になる。`edge/` の配信用バケットと `bootstrap/` の tfstate バケットは `AES256` のまま
