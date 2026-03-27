FROM apify/actor-node:22

COPY package.json ./

RUN npm install --omit=dev --prefer-offline \
    && npm cache clean --force \
    && rm -rf /tmp/*

COPY . ./
