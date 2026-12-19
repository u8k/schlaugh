FROM node:24-alpine
WORKDIR /usr/app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm install -g nodemon --silent
EXPOSE 3000
