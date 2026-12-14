# context7:map:start
map "$uri:$sent_http_content_type" $alazab_context7_search_link {
    default "";
    "~:text/(html|markdown)(;|$)" '<https://context7.com/api/v2/ask?siteKey=ask_e7cea0df23c393c86644ba77>; rel="search"; type="text/plain"; title="Search alazab.com"';
    "~/(llms|llms-full)\.txt:text/plain(;|$)" '<https://context7.com/api/v2/ask?siteKey=ask_e7cea0df23c393c86644ba77>; rel="search"; type="text/plain"; title="Search alazab.com"';
}
# context7:map:end

server {
    if ($host = www.alazab.com) {
        return 301 https://$host$request_uri;
    }
    if ($host = alazab.com) {
        return 301 https://$host$request_uri;
    }
    listen 80;
    server_name alazab.com www.alazab.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name alazab.com www.alazab.com;
    ssl_certificate /etc/letsencrypt/live/alazab.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/alazab.com/privkey.pem;

    client_max_body_size 10M;
    root /var/www/core/alazab-site/dist;
    index index.html;

    access_log /var/log/nginx/alazab-access.log;
    error_log /var/log/nginx/alazab-error.log;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;
    add_header Link $alazab_context7_search_link always; # context7
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;

    location /api/ {
        proxy_pass http://127.0.0.1:3004;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /auth/v1/ {
        proxy_pass http://127.0.0.1:3004;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location = /auth/meta-app/webhook {
        rewrite ^/auth/meta-app/webhook$ /api/webhook/whatsapp break;
        proxy_pass http://127.0.0.1:3004;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /meta/ {
        proxy_pass http://127.0.0.1:3004;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /webhook/ {
        proxy_pass http://127.0.0.1:3004;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /mcp/ {
        proxy_pass http://127.0.0.1:4005;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }

    location /mcp-daftra {
        proxy_pass http://127.0.0.1:4007/mcp;
        proxy_http_version 1.1;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location /mcp-uberfix/ {
        proxy_pass http://127.0.0.1:4006/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection '';
        proxy_cache off;
        chunked_transfer_encoding off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location ^~ /fm-files/ {
        alias /var/www/core/alazab-site/fm/;
        autoindex on;
        autoindex_format json;
        autoindex_exact_size off;
        autoindex_localtime on;
        add_header Cache-Control "no-store, no-cache, must-revalidate" always;
        add_header Link $alazab_context7_search_link always; # context7
        add_header X-Content-Type-Options "nosniff" always;
        charset utf-8;
    }

    location /dataset/ {
        alias /var/www/core/alazab-site/dataset/;
        autoindex on;
        autoindex_exact_size off;
        autoindex_localtime on;
        add_header Access-Control-Allow-Origin *;
        add_header Link $alazab_context7_search_link always; # context7
        add_header Cache-Control "no-cache, must-revalidate";
        charset utf-8;
    }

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

    location /admin/ {
        alias /var/www/core/alazab-site/dist/admin/;
        try_files $uri $uri/ /admin/index.html;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        add_header Link $alazab_context7_search_link always; # context7
        expires -1;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }

    location /assets/ {
        try_files $uri =404;
        expires 30d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
    }

    location = /favicon.ico {
        try_files $uri =404;
        expires 7d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
        log_not_found off;
        access_log off;
    }

    location = /robots.txt {
        try_files $uri =404;
        expires 1d;
        add_header Cache-Control "public";
        add_header Link $alazab_context7_search_link always; # context7
        log_not_found off;
        access_log off;
    }

    location = /manifest.webmanifest {
        try_files $uri =404;
        expires 1d;
        add_header Cache-Control "public";
        add_header Link $alazab_context7_search_link always; # context7
    }

    location = /site.webmanifest {
        try_files $uri =404;
        expires 1d;
        add_header Cache-Control "public";
        add_header Link $alazab_context7_search_link always; # context7
    }

    location = /og-image.jpg {
        try_files $uri =404;
        expires 30d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
    }

    location ~* \.(css|js|mjs|json|map|png|jpg|jpeg|gif|svg|webp|avif|ico|woff|woff2|ttf|otf)$ {
        try_files $uri =404;
        expires 30d;
        add_header Cache-Control "public, immutable";
        add_header Link $alazab_context7_search_link always; # context7
    }
}

