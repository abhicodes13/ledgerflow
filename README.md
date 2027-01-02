# LedgerFlow | AI-Powered Multi-Tenant B2B SaaS & Cloud-Native Infrastructure

An AI-powered, multi-tenant invoicing and financial operations SaaS built for freelancers and small businesses—featuring automated client billing, Stripe Connect payouts, Resend payment reminders, and a Gemini function-calling AI assistant.

LedgerFlow is engineered with a **Dual-Environment Architecture** to balance **live SaaS unit economics** with **enterprise cloud-native scalability**:

1. **Live Production SaaS (`main` branch):** Deployed on **Cloudflare Pages/Workers + Railway + Neon Serverless PostgreSQL** (~\$5/mo operational overhead) serving [invoicesandmoney.com](https://invoicesandmoney.com).
2. **Enterprise Cloud & GitOps Lab (`aws-enterprise-lab` branch):** Fully automated multi-AZ **AWS** infrastructure provisioned via **Terraform IaC**, containerized with **Docker (`linux/amd64`)**, deployed via **keyless GitHub Actions OIDC CI/CD**, orchestrated with **Kubernetes + ArgoCD GitOps**, and monitored with declarative **Prometheus & Grafana** rules.

---

## 🏛️ Dual-Environment System Architecture

```mermaid
flowchart TB
    subgraph PROD["🚀 Live SaaS Production (main branch — ~$5/mo)"]
        U1[Users & Businesses] -->|HTTPS| CF[Cloudflare Edge Frontend<br/>React + Vite]
        CF -->|REST + JWT| RW[Railway Compute<br/>Node.js + Express]
        RW -->|SSL/TLS| NEON1[(Neon Serverless Postgres<br/>Main Branch)]
        RW --> EXT[Stripe Connect • Resend • Gemini AI]
    end

    subgraph LAB["☁️ Enterprise Cloud & GitOps Architecture (aws-enterprise-lab)"]
        DEV[Developer git push] -->|OIDC JWT - Zero Static Keys| GHA[GitHub Actions CI]
        GHA -->|docker buildx linux/amd64| ECR[(Amazon ECR<br/>Commit SHA Tagged)]
        TF[Terraform IaC<br/>S3 Remote State + Locking] -->|Provisions| AWS
        subgraph AWS["AWS Multi-AZ VPC (us-east-1a / us-east-1b)"]
            CF2[CloudFront CDN] -->|OAC Private Access| S3[(Private S3 Bucket)]
            CF2 -->|/api/* HTTPS Routing| ALB[Application Load Balancer]
            ALB -->|Security Group Chaining| ECS[ECS Fargate / Kubernetes Pods]
        end
        ARGO[ArgoCD GitOps Controller] -.->|Auto-Syncs K8s Manifests| ECS
        PROM[Prometheus + Grafana] -.->|Scrapes /api/health & Metrics| ECS
        ECS -->|SSL/TLS| NEON2[(Neon Postgres<br/>Isolated aws-lab Branch)]
    end
```

---

## 🛠️ Technology Stack

- **Application Layer:** React, Vite, Tailwind CSS, Node.js, Express, PostgreSQL (`node-postgres` connection pooling), Gemini AI (function calling), Stripe Connect, Resend
- **Infrastructure as Code (IaC):** Terraform (Remote S3 Backend with native `.tflock` state locking, VPC, Multi-AZ Subnets, Chained Security Groups, ALB, ECS Fargate, S3 + CloudFront OAC)
- **CI/CD & Zero-Trust Security:** GitHub Actions, AWS IAM OpenID Connect (OIDC) Federation (`sts:AssumeRoleWithWebIdentity` locked to immutable GitHub repository claims), Amazon ECR
- **Orchestration, GitOps & Observability:** Docker (`node:20-alpine`), Kubernetes (`kind`), ArgoCD (`automated` sync + `selfHeal`), Prometheus (`PrometheusRule`), Grafana

---

## 🛡️ Core Engineering & Security Pillars

### 1. Multi-Tenant Row-Level Isolation

- All database queries are strictly scoped at the PostgreSQL driver layer via parameterized SQL filters bound to cryptographically verified **JSON Web Token (JWT)** claims, preventing cross-tenant data access.

### 2. Zero-Trust Cloud & CI/CD Perimeter

- **Keyless GitHub OIDC:** Eliminates long-lived `AWS_ACCESS_KEY_ID` secrets; GitHub Actions exchanges short-lived 15-minute tokens via AWS STS restricted strictly to this repository's immutable numeric ID.
- **Private Edge & Chained Firewalls:** Frontend assets live in a 100% private S3 bucket accessible solely via **CloudFront Origin Access Control (OAC)**, while backend compute Security Groups accept traffic exclusively from the Application Load Balancer (`alb_sg` → `ecs_sg`).
- **FinOps Discipline:** Enterprise AWS compute/ALB resources are provisioned on demand via Terraform and torn down cleanly after validation (`$0.00/hr` idle spend), while live user traffic runs on high-margin edge infrastructure.

### 3. Self-Healing Kubernetes & Declarative GitOps

- Kubernetes `Deployment` manifests enforce CPU/memory boundaries (`128Mi–256Mi`), `readinessProbe` traffic gating, and `livenessProbe` auto-restarts against `/api/health`.
- **ArgoCD** continuously reconciles `infrastructure/k8s/` against cluster state (`selfHeal: true`, `prune: true`) to prevent configuration drift and enable instant rollbacks.

---

## 📂 Repository Structure

```text
├── frontend/                     # React + Vite multi-tenant SaaS dashboard
├── backend/                      # Node.js + Express REST API, AI tools & Dockerfile
├── .github/workflows/
│   └── aws-deploy.yml            # Keyless OIDC CI/CD pipeline -> AWS ECR & ECS
└── infrastructure/
    ├── terraform/                # Multi-AZ VPC, ALB, ECS, CloudFront OAC & OIDC IAM
    ├── k8s/                      # Kubernetes Deployment & ClusterIP Service manifests
    ├── monitoring/               # Declarative PrometheusRule alerts & Grafana JSON
    └── argocd-app.yaml           # Declarative ArgoCD GitOps Application spec
```

---

## 💾 Relational Database Schema Topology

### 👤 Tenant Profiles (`users`)

| Column Name     | Data Type      | Constraints        | Architectural Intent                        |
| :-------------- | :------------- | :----------------- | :------------------------------------------ |
| `id`            | `SERIAL`       | `PRIMARY KEY`      | Unique global tenant record identity marker |
| `username`      | `VARCHAR(255)` | `UNIQUE, NOT NULL` | Account administrative lookup field         |
| `password_hash` | `VARCHAR(255)` | `NOT NULL`         | Cryptographically hashed profile password   |

### 📁 Client Directory (`clients`)

| Column Name | Data Type      | Constraints               | Architectural Intent                           |
| :---------- | :------------- | :------------------------ | :--------------------------------------------- |
| `id`        | `SERIAL`       | `PRIMARY KEY`             | Unique client billing reference pointer        |
| `user_id`   | `INT`          | `FOREIGN KEY ➔ users(id)` | Explicit row-level multi-tenant boundary wall  |
| `name`      | `VARCHAR(255)` | `NOT NULL`                | Client organization name                       |
| `email`     | `VARCHAR(255)` | `NOT NULL`                | Validated invoicing & reminder recipient email |

### 📄 Invoices Ledger (`invoices`)

| Column Name  | Data Type        | Constraints                 | Architectural Intent                                         |
| :----------- | :--------------- | :-------------------------- | :----------------------------------------------------------- |
| `id`         | `SERIAL`         | `PRIMARY KEY`               | Unique invoice tracking identifier                           |
| `user_id`    | `INT`            | `FOREIGN KEY ➔ users(id)`   | Multi-tenant fence bounding records to owners                |
| `client_id`  | `INT`            | `FOREIGN KEY ➔ clients(id)` | Relational lookup anchor to client profile                   |
| `amount`     | `NUMERIC(12, 2)` | `NOT NULL`                  | Precision decimal field tracking invoice balances            |
| `status`     | `VARCHAR(50)`    | `DEFAULT 'Unsettled'`       | Operational lifecycle state (`Unsettled`, `Paid`, `Overdue`) |
| `created_at` | `TIMESTAMP`      | `DEFAULT NOW()`             | Chronological index field for cash-flow analytics            |
