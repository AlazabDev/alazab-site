# context7:map:start
map "$uri:$sent_http_content_type" $alazab_context7_search_link {
    default "";
    "~:text/(html|markdown)(;|$)" '<https://context7.com/api/v2/ask?siteKey=ask_e7cea0df23c393c86644ba77>; rel="search"; type="text/plain"; title="Search alazab.com"';
    "~/(llms|llms-full)\.txt:text/plain(;|$)" '<https://context7.com/api/v2/ask?siteKey=ask_e7cea0df23c393c86644ba77>; rel="search"; type="text/plain"; title="Search alazab.com"';
}
# context7:map:end

# Production Nginx vhost for alazab.com
# Expected frontend release path: /srv/apps/alazab-site/current/dist
# Expected backend listeners: API 127.0.0.1:3004, MCP 127.0.0.1:4005

server {
    listen 80;
    listen [::]:80;
    server_name alazab.com www.alazab.com;
    return 301 https://alazab.com$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name www.alazab.com;

    ssl_certificate /etc/letsencrypt/live/alazab.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/alazab.com/privkey.pem;

    return 301 https://alazab.com$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name alazab.com;

    ssl_certificate /etc/letsencrypt/live/alazab.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/alazab.com/privkey.pem;

    root /srv/apps/alazab-site/current/dist;
    index index.html;

    client_max_body_size 10M;
    server_tokens off;

    access_log /var/log/nginx/alazab-access.log;
    error_log /var/log/nginx/alazab-error.log warn;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
    add_header Link $alazab_context7_search_link always; # context7
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "camera=(), microphone=(self), geolocation=(self)" always;

    location = /health {
        proxy_pass http://127.0.0.1:3004/health;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        access_log off;
    }

    location = /ready {
        proxy_pass http://127.0.0.1:3004/ready;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        access_log off;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:3004/api/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 10s;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }

    location /auth/v1/ {
        proxy_pass http://127.0.0.1:3004/auth/v1/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location = /auth/meta-app/webhook {
        proxy_pass http://127.0.0.1:3004/api/webhook/whatsapp;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /mcp/ {
        proxy_pass http://127.0.0.1:4005/mcp/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # Decoupled /az team & AI-agent portal served directly from public/az (independent of Vite builds)
    location = /az {
        return 301 /az/;
    }

    location ^~ /az/ {
        alias /var/www/core/alazab-site/public/az/;
        index index.html;
        autoindex on;
        autoindex_exact_size off;
        autoindex_localtime on;
        charset utf-8;
        add_header Access-Control-Allow-Origin "*" always;
        add_header Link $alazab_context7_search_link always; # context7
        add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS" always;
        add_header Cache-Control "no-cache, must-revalidate" always;
        add_header X-Content-Type-Options "nosniff" always;

        location ~ ^/az/(.*/)?\. {
            deny all;
        }
    }

    location = /index.html {
        try_files /index.html =404;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        add_header Link $alazab_context7_search_link always; # context7
        expires -1;
    }

    location /assets/ {
        try_files $uri =404;
        expires 30d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
        access_log off;
    }

    location ~* \.(?:png|jpg|jpeg|gif|svg|webp|avif|ico|woff|woff2|ttf|otf)$ {
        try_files $uri =404;
        expires 30d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
        access_log off;
    }

    # Explicitly serve only reviewed discovery files; never allow arbitrary dotfiles.
    location ~ ^/\.well-known/(ard|ai-catalog|mcp-server-card|mcp|openai-app)\.json$ {
        default_type application/json;
        try_files $uri =404;
    }

    location ~ /\. {
        deny all;
    }

    location / {
        try_files $uri $uri/ /index.html;
        add_header Cache-Control "no-cache, must-revalidate";
        add_header Link $alazab_context7_search_link always; # context7
    }
}
