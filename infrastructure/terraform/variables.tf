variable "database_url" {
  type      = string
  sensitive = true
}

variable "jwt_secret" {
  type      = string
  sensitive = true
}

variable "gemini_api_key" {
  type      = string
  sensitive = true
}

variable "gemini_model" {
  type    = string
  default = "gemini-2.5-flash"
}

variable "stripe_secret_key" {
  type      = string
  sensitive = true
}

variable "stripe_webhook_secret" {
  type      = string
  sensitive = true
  default   = ""
}

variable "resend_api_key" {
  type      = string
  sensitive = true
}

variable "email_from" {
  type = string
}

variable "frontend_production_url" {
  type    = string
  default = "https://d3047tybmp09gq.cloudfront.net"
}
