# Serves the same files as tools.whosane.dev, with no Cloudflare involved.
# docker build -t tools . && docker run --rm -p 8080:80 tools
FROM nginx:1.31.11-alpine
COPY . /usr/share/nginx/html/
# nginx does not read _headers (Cloudflare's file), so the image sent none of the
# security headers and served the file itself (#37). They are generated from it
# here, so the two hosts cannot drift apart. Only a "/*" block is understood; the
# build fails on anything else rather than dropping it.
RUN cd /usr/share/nginx/html \
 && awk '/^#/ || /^[ \t]*$/ || /^\/\*[ \t]*$/ { next } \
      /^[ \t]+[A-Za-z-]+: / { sub(/^[ \t]+/, ""); i = index($0, ": "); \
        printf "add_header %s \"%s\" always;\n", substr($0, 1, i - 1), substr($0, i + 2); n++; next } \
      { print "_headers: cannot translate: " $0 > "/dev/stderr"; bad = 1; exit } \
      END { exit bad || !n }' _headers > /etc/nginx/conf.d/security-headers.conf \
 && rm _headers \
 && sed -i 's|^\( *\)server_name .*|&\n\1error_page 404 /404.html;|' /etc/nginx/conf.d/default.conf \
 && grep -q 'error_page 404 /404.html;' /etc/nginx/conf.d/default.conf \
 && nginx -t
