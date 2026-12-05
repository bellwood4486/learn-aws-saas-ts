# app

セッション毎に作り直すapp層。ECS Fargate（api/workerサービス）とALB（apiのみ）を持つ。

## 依存

- `infra/bootstrap/`（tfstateバケット）
- `infra/network/`（VPC・subnet・SG。`ecs`SGはM2で作成済みでALBからのapp_port ingress・RDS/HTTPS egressを既に満たすため変更不要）
- `infra/platform/`（ECRリポジトリ・DynamoDBテーブル・SQSキュー・S3バケット・Cognito User Pool/App Client・KMSキー。M4でARN出力を2つ、M5でCognito出力を2つ、M10で`app_kms_key_arn`を追加した）
- `infra/data/`（RDSのDB認証情報シークレット）

## image_tag について

ECRリポジトリは`image_tag_mutability = "IMMUTABLE"`（M1で決定済み）のため、`latest`のような使い回しタグは使えない。`var.image_tag`にデフォルトは無く、commit SHAを明示的に渡す必要がある。

- `just up` / `just tf-apply app` / `just tf-destroy app` を単独で使う場合は、事前に環境変数で渡す:
  ```
  TF_VAR_image_tag="$(git rev-parse --short HEAD)" just tf-apply app
  ```
- apply前に **その commit SHA のイメージが ECR に push 済み** であること（`just image-build && just image-push`）。未pushのタグを指定すると、ECS タスクは `CannotPullContainerError` で起動に失敗する

## 出力

| 名前 | 用途 |
|---|---|
| `alb_dns_name` | ALB の DNS 名。curl での動作確認、M7 で edge 層が CloudFront オリジンとして使う |
| `ecs_cluster_name` | ECS クラスタ名 |
| `aws_region` | 全層で共通のリージョン |

## 注意

- **セッション毎レイヤー。** 使い終わったら `just tf-destroy app` で必ず壊す（ALB $0.024/h + Fargate分が課金され続ける）
- **api サービスのみ ALB に紐付く。** worker は SQS をロングポーリングするだけなので ALB 不要
- **api/worker は同じ ECR イメージを共用し、ECS タスク定義の `command` で切り替える**（意図的な簡略化。M1 で ECR リポジトリを1つにしたことと対応する）
- **task role は api/worker で分離している。** api は DynamoDB(Put/Get)・SQS(Send)・Secrets Manager(db) のみ、worker は DynamoDB(Put)・S3(Put)・SQS(Receive/Delete)・Secrets Manager(db) のみを許可する。execution role（ECR pull・Logs書き込み）はビジネス権限を含まないため共用する
- **KMS キーを直接使えるのは api だけ（M10）。** api の task role は `kms:GenerateDataKey` / `kms:Decrypt` を、暗号化コンテキストに `table = items` を含む呼び出しに限って許可する（`items.note` の暗号化・復号）。鍵 ARN は環境変数 `FIELD_KEY_ARN` で api にだけ渡す。worker は `note` を復号せず、鍵は `kms:ViaService = s3.<region>.amazonaws.com` の条件付きで S3 経由（SSE-KMS の `PutObject`）でしか使えない。IAM の `resources` はどちらも鍵 ARN（`app_kms_key_arn`）で、alias は使わない
- **destroy 順序に注意。** `infra/network` が先に destroy されると `terraform_remote_state` の参照先が無くなり `app` の plan が壊れる。`app` → `data` → `network` の順で destroy する
- **新規の RDS には migration が無い。** `infra/data/` を新しく apply した直後は `items` テーブルが無く、`POST /api/items` は `relation "items" does not exist` で 500 になる。`just tf-apply app` の前に `just db-tunnel`（別ターミナル/バックグラウンド）→ `just db-migrate` を必ず実行する
- **実機検証の所要時間の目安。** `network` apply 約2分（NAT Gatewayが支配的）、`data` apply 約6〜7分（RDSが支配的）、`app` apply 約2〜3分（ALBが支配的）。`aws ecs wait services-stable` は task が healthy になるまで概ね数十秒〜1分で完了した
- **POST → worker処理完了までの遅延は数秒。** `receiveMessages` が `WaitTimeSeconds=5` のロングポーリングのため、`POST` 直後の `GET` は `status: "pending"` のままのことがある。5秒程度待って再試行すれば `"processed"` になる

## 実験: worker の KMS 権限を外すと何が起きるか（M10 例 A）

アプリ用バケットは SSE-KMS なので、worker の `s3:PutObject` は S3 が代わりに `kms:GenerateDataKey` を呼べて初めて成功する。IAM の権限の足し忘れは Terraform では分からず、実行時にしか出ないことを確かめる。自動化はせず、手で 1 回やって戻す。

1. `iam.tf` の `data.aws_iam_policy_document.worker_task` から `KmsAppKeyViaS3` の `statement` をコメントアウトする
2. `TF_VAR_image_tag=<SHA> just tf-apply app`（plan / apply はエラー無しで通る）
3. ALB に `POST /api/items` を投げる（api は 201 を返す）
4. worker のログ（CloudWatch Logs の worker のロググループ）に、S3 の `PutObject` が KMS の AccessDenied で失敗したことが出る。メッセージは削除されずに再配送され、`maxReceiveCount`（3 回）を超えると DLQ に移る
5. コメントアウトを戻して `just tf-apply app` をやり直す
