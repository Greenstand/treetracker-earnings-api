FROM node:22-bookworm-slim
WORKDIR /app
ENV PATH /app/node_modules/.bin:$PATH
COPY package.json ./
COPY package-lock.json ./
RUN npm ci --ignore-scripts
COPY . ./
CMD [ "node", "." ]
