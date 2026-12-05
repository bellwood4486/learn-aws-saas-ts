# アプリ用の顧客管理キー（CMK）。S3 の SSE-KMS（例 A）と items.note のエンベロープ暗号化（例 B）で共有する 1 本だけ。
# セッション毎の層ではなく platform に置くのは、CMK の削除に最低 7 日の待機が要り、
# just down のたびに削除待ちの鍵（と取り直せない alias）が残ってしまうため。

# 鍵ポリシーはアカウント root への委譲だけにし、誰が鍵を使えるかは IAM ポリシー側で書く。
# この委譲を外すと、ローカルの SSO ロールを含めて IAM では鍵に触れなくなり、締め出される。
data "aws_iam_policy_document" "app_kms_key" {
  statement {
    sid       = "EnableIamPolicies"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }
}

resource "aws_kms_key" "app" {
  description             = "${var.project_name} app key (S3 SSE-KMS and items.note envelope encryption)"
  policy                  = data.aws_iam_policy_document.app_kms_key.json
  deletion_window_in_days = 7
  enable_key_rotation     = true
  rotation_period_in_days = 365
}

# alias は CLI / SDK の KeyId 用。IAM の resources には一致しないので、IAM には必ず鍵 ARN を書く。
resource "aws_kms_alias" "app" {
  name          = "alias/${var.project_name}-app"
  target_key_id = aws_kms_key.app.key_id
}
