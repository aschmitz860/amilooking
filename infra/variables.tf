variable "name" {
  description = "Name prefix for every resource (and the SSM parameter path)"
  default     = "amilooking"
}

variable "region" {
  default = "us-east-1"
}

variable "availability_zone" {
  description = "Must offer the instance type"
  default     = "us-east-1a"
}

variable "instance_type" {
  description = "GPU instance. g4dn.2xlarge (NVIDIA T4, 8 vCPU); g4dn.xlarge is cheaper but decodes footage more slowly"
  default     = "g4dn.2xlarge"
}

variable "disk_gb" {
  description = "Root disk: OS (75 GB minimum for the NVIDIA image), container, models and footage"
  default     = 100
}

variable "idle_minutes" {
  description = "The server stops itself after this long with nobody using it and nothing processing"
  default     = 30
}

variable "max_uptime_hours" {
  description = "Hard stop, even if busy, as a cost cap"
  default     = 12
}

variable "upload_retention_days" {
  description = "Uploaded originals in S3 are deleted after this many days"
  default     = 14
}

variable "tags" {
  type    = map(string)
  default = {}
}
