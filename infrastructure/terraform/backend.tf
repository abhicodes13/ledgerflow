# 1. Custom VPC & Public Subnets across 2 Availability Zones
resource "aws_vpc" "ledger_vpc" {
  cidr_block           = "10.0.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = { Name = "ledger-vpc" }
}

resource "aws_internet_gateway" "ledger_igw" {
  vpc_id = aws_vpc.ledger_vpc.id
  tags   = { Name = "ledger-igw" }
}

resource "aws_subnet" "public_a" {
  vpc_id                  = aws_vpc.ledger_vpc.id
  cidr_block              = "10.0.1.0/24"
  availability_zone       = "us-east-1a"
  map_public_ip_on_launch = true
  tags                    = { Name = "ledger-public-a" }
}

resource "aws_subnet" "public_b" {
  vpc_id                  = aws_vpc.ledger_vpc.id
  cidr_block              = "10.0.2.0/24"
  availability_zone       = "us-east-1b"
  map_public_ip_on_launch = true
  tags                    = { Name = "ledger-public-b" }
}

resource "aws_route_table" "public_rt" {
  vpc_id = aws_vpc.ledger_vpc.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.ledger_igw.id
  }
}

resource "aws_route_table_association" "a" {
  subnet_id      = aws_subnet.public_a.id
  route_table_id = aws_route_table.public_rt.id
}

resource "aws_route_table_association" "b" {
  subnet_id      = aws_subnet.public_b.id
  route_table_id = aws_route_table.public_rt.id
}

# 2. Security Groups (ALB allows HTTP 80; ECS only accepts Port 5000 from ALB)
resource "aws_security_group" "alb_sg" {
  name   = "ledger-alb-sg"
  vpc_id = aws_vpc.ledger_vpc.id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "ecs_sg" {
  name   = "ledger-ecs-sg"
  vpc_id = aws_vpc.ledger_vpc.id

  ingress {
    from_port       = 5000
    to_port         = 5000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb_sg.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# 3. Application Load Balancer (ALB) + Health Check on /api/health
resource "aws_lb" "ledger_alb" {
  name               = "ledger-backend-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb_sg.id]
  subnets            = [aws_subnet.public_a.id, aws_subnet.public_b.id]
}

resource "aws_lb_target_group" "ledger_tg" {
  name        = "ledger-backend-tg"
  port        = 5000
  protocol    = "HTTP"
  vpc_id      = aws_vpc.ledger_vpc.id
  target_type = "ip"

  health_check {
    path                = "/api/health"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
    matcher             = "200"
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.ledger_alb.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.ledger_tg.arn
  }
}

# 4. IAM Role & CloudWatch Log Group for ECS Fargate
resource "aws_cloudwatch_log_group" "ecs_logs" {
  name              = "/ecs/ledger-backend"
  retention_in_days = 7
}

resource "aws_iam_role" "ecs_task_execution_role" {
  name = "ledger-ecs-task-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution_policy" {
  role       = aws_iam_role.ecs_task_execution_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# 5. ECS Cluster, Task Definition & Fargate Service
resource "aws_ecs_cluster" "ledger_cluster" {
  name = "ledger-cluster"
}

resource "aws_ecs_task_definition" "ledger_task" {
  family                   = "ledger-backend-task"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.ecs_task_execution_role.arn

  container_definitions = jsonencode([{
    name      = "ledger-backend"
    image     = "118462783711.dkr.ecr.us-east-1.amazonaws.com/ledger-backend:latest"
    essential = true

    portMappings = [{
      containerPort = 5000
      protocol      = "tcp"
    }]

    environment = [
      { name = "PORT", value = "5000" },
      { name = "NODE_ENV", value = "production" },
      { name = "DATABASE_URL", value = var.database_url },
      { name = "JWT_SECRET", value = var.jwt_secret },
      { name = "GEMINI_API_KEY", value = var.gemini_api_key },
      { name = "GEMINI_MODEL", value = var.gemini_model },
      { name = "STRIPE_SECRET_KEY", value = var.stripe_secret_key },
      { name = "STRIPE_WEBHOOK_SECRET", value = var.stripe_webhook_secret },
      { name = "RESEND_API_KEY", value = var.resend_api_key },
      { name = "EMAIL_FROM", value = var.email_from },
      { name = "FRONTEND_PRODUCTION_URL", value = var.frontend_production_url }
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.ecs_logs.name
        "awslogs-region"        = "us-east-1"
        "awslogs-stream-prefix" = "ecs"
      }
    }
  }])
}

resource "aws_ecs_service" "ledger_service" {
  name            = "ledger-backend-service"
  cluster         = aws_ecs_cluster.ledger_cluster.id
  task_definition = aws_ecs_task_definition.ledger_task.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = [aws_subnet.public_a.id, aws_subnet.public_b.id]
    security_groups  = [aws_security_group.ecs_sg.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.ledger_tg.arn
    container_name   = "ledger-backend"
    container_port   = 5000
  }

  depends_on = [aws_lb_listener.http]
}

output "backend_alb_url" {
  value = "http://${aws_lb.ledger_alb.dns_name}"
}
